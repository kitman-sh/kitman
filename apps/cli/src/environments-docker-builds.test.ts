import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { closedNetwork } from '@kitman/agent-runtime/environment/engine-http'
import * as Effect from 'effect/Effect'
import {
  buildCommands,
  buildLeak,
  buildWith,
  findInImage,
  hostBehindTestCa,
  prepareBuilds,
  removePlugin
} from './docker-build.test-support'
import { egressDeciderTo } from './egress-decider.test-support'
import {
  Machines,
  dockerObstacle,
  kitmanImage,
  placeholderAddress,
  realEngineTests,
  reference
} from './environments.test-support'

/** A VM of Kitman's own image with projects to build, which reaches only a host behind a certificate it does not trust. */
const environmentWithBuilds = Effect.gen(function* () {
  const machines = yield* Machines
  const { port, ca, received } = yield* hostBehindTestCa
  const { address } = yield* egressDeciderTo({ destination: `${placeholderAddress}:443`, port })

  const machine = yield* machines.create(yield* kitmanImage, {
    allowedHosts: closedNetwork.allowedHosts,
    diskVolumes: ['/var/lib/docker'],
    cpus: 2,
    memoryMb: 2048
  })

  yield* machines.start(machine, { address, token: 'e'.repeat(64), mediated: true })
  yield* machines.shell(machine, 'kitman-environment-ready')
  yield* machines.shell(machine, prepareBuilds(ca))

  return { received, shell: (script: string) => machines.shell(machine, script) }
})

realEngineTests(it => {
  it.effect(
    'reaches a host behind a test certificate from a step of each Docker build command, once the Dockerfile asks for it',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { received, shell } = yield* environmentWithBuilds
        const untrusted = 'curl: (60)\n'

        for (const command of buildCommands) {
          received.length = 0
          expect([command.name, yield* shell(buildWith(command, 'silent', reference))]).toEqual([
            command.name,
            untrusted
          ])
          expect(received).toEqual([])

          expect([command.name, yield* shell(buildWith(command, 'asks', reference))]).toEqual([command.name, 'built\n'])
          expect(received).toEqual(command.tags.map(() => `Bearer ${reference}`))
        }

        received.length = 0
        yield* shell(removePlugin)

        for (const command of buildCommands)
          expect([command.name, yield* shell(buildWith(command, 'asks', reference))]).toEqual([command.name, untrusted])

        expect(received).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'leaves neither certificate nor reference in the layers or history of an image from each Docker build command',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { shell } = yield* environmentWithBuilds

        for (const command of buildCommands) {
          expect(yield* shell(buildWith(command, 'asks', reference))).toBe('built\n')

          for (const tag of command.tags)
            expect([tag, yield* shell(findInImage(`asks-${tag}`, reference))]).toEqual([tag, 'layers: answer\n'])
        }

        expect(yield* shell(buildLeak(reference))).toBe('built\n')
        expect((yield* shell(findInImage('leaks', reference))).trim().split('\n')).toEqual([
          'layers: answer',
          'layers: certificate',
          'layers: reference',
          'metadata: certificate',
          'metadata: reference',
          'history: certificate',
          'history: reference'
        ])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
