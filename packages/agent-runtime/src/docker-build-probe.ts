import { buildArchitectureOf, type BuildArchitecture, dockerBuildReasonLimit } from '@kitman/core'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Stream from 'effect/Stream'
import { CommandEvent, EngineUnavailable, type EngineValue, type EnvironmentImage, GiB } from './environment/engine'

/** Whether Docker builds images in a Runner's Environments: for which architecture, or why not. */
export type DockerBuildSupport = { readonly architecture: BuildArchitecture } | { readonly unavailable: string }

export const dockerBuildUnavailable = (reason: string): DockerBuildSupport => ({
  unavailable: reason.slice(0, dockerBuildReasonLimit)
})

/** From `scratch`, so it needs no registry. */
const smallBuild = `cd "$(mktemp -d)" && printf 'FROM scratch\\nCOPY Dockerfile /\\n' >Dockerfile && docker build . 2>&1`

const outputTailChars = 300

const within = <A, E, R>(step: string, duration: Duration.Input, effect: Effect.Effect<A, E, R>) =>
  Effect.timeoutOrElse(Effect.interruptible(effect), {
    duration,
    orElse: () => Effect.fail(new EngineUnavailable({ reason: `${step} took too long` }))
  })

/** Builds a small image with the Docker of an Environment of its own, which it removes. */
export const probeDockerBuild = (options: {
  readonly engine: EngineValue
  readonly runnerId: string
  readonly image: EnvironmentImage
  /** As `process.arch` names it. */
  readonly processor: string
}): Effect.Effect<DockerBuildSupport> => {
  const { engine, runnerId, image, processor } = options
  const architecture = buildArchitectureOf(processor)

  if (architecture === undefined)
    return Effect.succeed(dockerBuildUnavailable(`Kitman builds no images on a ${processor} processor.`))

  const build = (environment: string) =>
    Effect.gen(function* () {
      const command = yield* engine.run(environment, { command: ['sh', '-c', smallBuild] })
      const decoder = new TextDecoder()
      let written = ''
      let exitCode = 1

      yield* Stream.runForEach(engine.follow(command), event =>
        Effect.sync(() => {
          if (CommandEvent.$is('Output')(event))
            written = (written + decoder.decode(event.bytes, { stream: true })).slice(-outputTailChars)
          else exitCode = event.exit.exitCode
        })
      )

      return exitCode === 0
        ? { architecture }
        : dockerBuildUnavailable(
            `\`docker build\` of a small image in an Environment ended with exit code ${exitCode}: ${written.trim()}`
          )
    })

  return Effect.acquireUseRelease(
    within(
      'creating the Environment of the test build',
      // The first one downloads the Environment image.
      '15 minutes',
      engine.create({ runnerId, work: { kind: 'other' }, image, cpus: 2, memory: GiB.make(2) })
    ),
    ({ id }) =>
      Effect.andThen(
        within('starting the Environment of the test build', '2 minutes', engine.start(id)),
        within('the test build', '2 minutes', build(id))
      ),
    ({ id }) =>
      within('removing the Environment of the test build', '90 seconds', engine.remove(id)).pipe(
        Effect.catch(({ message }) => Effect.logWarning('docker_build_probe_left', message))
      )
  ).pipe(
    Effect.catch(({ message }) =>
      Effect.succeed(dockerBuildUnavailable(`Docker could not be tried in an Environment. ${message}`))
    )
  )
}
