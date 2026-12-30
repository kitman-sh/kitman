import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { testAuthority } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { Engine, GiB } from '@kitman/agent-runtime/environment/engine'
import { certificateMount } from '@kitman/agent-runtime/environment/environment-builds'
import { runnerAuthority } from '@kitman/agent-runtime/runner-authority'
import type { RepositoryCheck } from '@kitman/core'
import * as Effect from 'effect/Effect'
import {
  buildAndFail,
  buildAndLook,
  buildCommands,
  leakAndLook,
  linkedBuildx,
  ownBuildx,
  prepareBuilds
} from './docker-build.test-support'
import { dockerObstacle, kitmanImage, Machines, realEngineTests } from './environments.test-support'
import { planted, reference, token, verificationsWithSecrets } from './secret-hosts.test-support'

/** Runs checks with a Secret for a host behind a certificate its Environment does not know, after a check that makes projects. */
const building = Effect.gen(function* () {
  const { authorityDirectory, received, secretHost, verified } = yield* verificationsWithSecrets
  const { certificate } = yield* runnerAuthority(authorityDirectory)

  return {
    certificate,
    received,
    said: (checks: readonly Pick<RepositoryCheck, 'name' | 'command'>[]) =>
      Effect.flatMap(
        verified(
          [
            { name: 'prepare', command: prepareBuilds(secretHost) },
            ...checks.map(check => ({ ...check, secrets: ['API_TOKEN'] }))
          ],
          token
        ),
        checksRun => {
          const [prepared, ...ran] = checksRun ?? []

          if (prepared?.status !== 'passed') return Effect.die(new Error(prepared?.outputTail ?? 'No check ran.'))

          return Effect.succeed(ran.map(({ name, status, outputTail }) => ({ name, status, said: outputTail })))
        }
      )
  }
})

/** A started Environment of Kitman's image, and what has it trust the authority of a Runner. */
const started = Effect.gen(function* () {
  const engine = yield* Engine
  const machines = yield* Machines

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

  return {
    shell: (script: string, user?: string) => machines.shell(id, script, user),
    trust: engine.trust(id, testAuthority('Authority of a Runner').certPem)
  }
})

const offered = 'own buildx build --secret id=kitman_ca,src=/etc/kitman/trust.pem .\n'

realEngineTests(it => {
  it.effect(
    'reaches a host that needs a reference from a step of each Docker build command, and keeps neither certificate nor reference in the image',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { certificate, received, said } = yield* building

        expect(
          yield* said([
            ...buildCommands.map(command => ({ name: command.name, command: buildAndLook(command, certificate) })),
            { name: 'leaks', command: leakAndLook(certificate) }
          ])
        ).toEqual([
          ...buildCommands.map(({ name, tags }) => ({
            name,
            status: 'passed',
            said: tags.map(tag => `${tag}: layers: answer\n`).join('')
          })),
          {
            name: 'leaks',
            status: 'passed',
            said: [
              'layers: answer',
              'layers: certificate',
              'layers: reference',
              'metadata: certificate',
              'metadata: reference',
              'history: certificate',
              'history: reference\n'
            ].join('\n')
          }
        ])
        expect([...received]).toEqual([`secret.test Bearer ${planted}`])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'says which line to add to a step that does not ask for the certificate, with each Docker build command',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { received, said } = yield* building

        expect(
          yield* said(
            buildCommands.map(({ name, run }) => ({
              name,
              command: buildAndFail('silent', run('silent'), ['curl: (60)', certificateMount])
            }))
          )
        ).toEqual(
          buildCommands.map(({ name }) => ({ name, status: 'passed', said: `curl: (60)\n${certificateMount}\n` }))
        )
        expect([...received]).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'refuses a build argument with a reference by name from the command line, a variable, a bake file and a Compose file',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { said } = yield* building
        const refusal = `The build argument TOKEN holds the reference ${reference}`

        const commands = [
          'docker build --build-arg "TOKEN=$API_TOKEN" .',
          'TOKEN=$API_TOKEN docker buildx build --build-arg TOKEN .',
          'TOKEN=$API_TOKEN docker buildx bake',
          'TAG=compose TOKEN=$API_TOKEN docker compose build',
          'TAG=up TOKEN=$API_TOKEN docker compose up --build'
        ]

        expect(
          yield* said(
            commands.map((command, index) => ({
              name: `build-${index}`,
              command: buildAndFail('argues', command, [refusal])
            }))
          )
        ).toEqual(commands.map((_, index) => ({ name: `build-${index}`, status: 'passed', said: `${refusal}\n` })))
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    "offers the certificate before a buildx of the user's own, and to a build with other Docker settings",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { shell, trust } = yield* started

        yield* shell(ownBuildx)
        // Work that is taken up again has it installed twice.
        yield* trust
        yield* trust

        for (const settings of ['', 'DOCKER_CONFIG=/tmp/other', 'HOME=/tmp'])
          expect([settings, yield* shell(`${settings} docker buildx build .`)]).toEqual([settings, offered])

        expect(yield* shell('docker buildx build .', '0')).toBe(offered)

        expect(yield* shell('stat -c %U ~/.docker/cli-plugins/docker-buildx')).toBe('kitman\n')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    'starts the buildx of an image whose plugin directories link to each other',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { shell, trust } = yield* started

        for (const place of ['user', 'shared'] as const) {
          yield* shell(linkedBuildx(place), '0')
          yield* trust
          yield* trust

          expect([place, yield* shell('timeout 20 docker buildx build .')]).toEqual([place, offered])
        }
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
