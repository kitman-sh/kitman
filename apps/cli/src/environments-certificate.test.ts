import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import { Engine, type EngineValue } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { makeEnvironmentSnapshots } from '@kitman/agent-runtime/environment-snapshots'
import { runnerAuthority } from '@kitman/agent-runtime/runner-authority'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { verifyingOn } from './checks-in-vm.test-support'
import { checkedWork } from './environment-checks.test-support'
import {
  EngineFilesUnderTest,
  Machines,
  dockerObstacle,
  images,
  kitmanImage,
  realEngineTests
} from './environments.test-support'
import { hostBehindAuthority, trustedAnswer } from './trusted-host.test-support'
import { freePort } from './user-unit'

/** The line of a PEM block that no other has: it holds the serial number of a certificate, or a part of a key. */
const ownLine = (pem: string) => pem.trim().split('\n')[1] ?? ''

/**
 * Runs Verifications whose Egress finds `trusted.test` on this machine, behind a certificate of their Runner's
 * authority. `held` says what of the authority the files of each Environment had as it was removed, and `containers`
 * which its Docker ran before and after it came to trust the certificate.
 */
const verificationsBehindAuthority = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  const machines = yield* Machines
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kegr-' })
  const runnerId = `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
  const authorityDirectory = `${directory}/authority`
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

  const holds = (environment: string, pem: string) =>
    asRoot(
      environment,
      `if grep -rqsF --exclude-dir=proc --exclude-dir=sys --devices=skip -e '${ownLine(pem)}' /; then echo held; fi`
    ).pipe(Effect.map(said => said !== ''))

  const running = (environment: string) =>
    asRoot(
      environment,
      "! command -v docker >/dev/null || docker ps --quiet | xargs -r docker inspect --format '{{.Id}} {{.State.StartedAt}}'"
    )

  const watched: EngineValue = {
    ...engine,
    trust: (environment, certificate) =>
      Effect.gen(function* () {
        const before = yield* running(environment)
        yield* engine.trust(environment, certificate)
        containers.push({ before, after: yield* running(environment) })
      }),
    remove: environment =>
      Effect.gen(function* () {
        const listed = (yield* engine.list({ runnerId })).find(({ id }) => id === environment)

        if (listed?.state === 'running')
          held.push({
            kind: listed.work.kind,
            certificate: yield* holds(environment, authority.certificate),
            key: yield* holds(environment, authority.key)
          })

        yield* engine.remove(environment)
      })
  }

  const snapshotDirectory = `${files.snapshots}/${runnerId}`
  const snapshots = yield* makeEnvironmentSnapshots({ directory: snapshotDirectory })

  const { verify } = yield* verifyingOn(watched, {
    files,
    image: yield* kitmanImage,
    runnerId,
    snapshots,
    hosts: [`trusted.test:${port}`],
    authorityDirectory
  })

  const snapshotBuilt = Effect.map(fs.readDirectory(snapshotDirectory, { recursive: true }), names =>
    names.some(name => name.endsWith('/about.json'))
  ).pipe(Effect.repeat({ until: built => built, schedule: Schedule.spaced('1 second') }), Effect.timeout('8 minutes'))

  return {
    verify,
    snapshotBuilt,
    held,
    containers,
    host: `trusted.test:${port}`,
    digest,
    left: engine.list({ runnerId })
  }
})

realEngineTests(it => {
  it.effect(
    "has curl, git, Node, Python and Docker accept a certificate of the Runner's authority, from the image and from a snapshot that does not hold it, and keeps the authority's key out",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, snapshotBuilt, held, containers, host, digest, left } = yield* verificationsBehindAuthority

        const origin = yield* checkedOrigin({
          main: {
            'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: { setup: 'docker info --format installed' },
  checks: { docker: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['docker'] }] }
})
`,
            '.tool-versions': 'node 26.15.1\npython 3.14.11\n'
          },
          feature: {}
        })

        const verified = Effect.gen(function* () {
          const outcome = yield* verify(checkedWork(origin, []), {
            resolveChecks: () =>
              Effect.succeed({
                checks: [
                  { name: 'curl', command: `curl --fail --silent --show-error https://${host}/` },
                  // Neither reads a variable: the system store alone has the certificate.
                  { name: 'store', command: `env --ignore-environment curl -fsS https://${host}/` },
                  { name: 'git', command: `git ls-remote https://${host}/repository.git refs/heads/main` },
                  {
                    name: 'node',
                    command: `node --eval "fetch('https://${host}/').then(answer => answer.text()).then(console.log)"`
                  },
                  {
                    name: 'python',
                    command: `python -c "from urllib.request import urlopen; print(urlopen('https://${host}/').read().decode())"`
                  },
                  {
                    name: 'docker',
                    command: `docker pull --quiet ${host}/served && docker image ls --digests --format '{{.Digest}}' ${host}/served`
                  }
                ]
              })
          })

          expect(outcome.failureSummary).toBeUndefined()
          expect(outcome.evidence?.head.checks).toMatchObject([
            { name: 'curl', status: 'passed', outputTail: trustedAnswer },
            { name: 'store', status: 'passed', outputTail: trustedAnswer },
            { name: 'git', status: 'passed', outputTail: expect.stringMatching(/^1{40}\trefs\/heads\/main$/mu) },
            { name: 'node', status: 'passed', outputTail: `${trustedAnswer}\n` },
            { name: 'python', status: 'passed', outputTail: `${trustedAnswer}\n` },
            { name: 'docker', status: 'passed', outputTail: `${host}/served:latest\n${digest}\n` }
          ])
        })

        yield* verified

        yield* snapshotBuilt

        yield* verified

        // A snapshot is built in one Environment, and tried in another.
        const given = { kind: 'check', certificate: true, key: false }
        const prepared = { kind: 'preparation', certificate: false, key: false }
        expect(held).toEqual([given, prepared, prepared, given])

        const [fromImage, fromSnapshot] = containers
        expect(fromImage).toEqual({ before: '', after: '' })
        expect(fromSnapshot?.before).toMatch(/^[0-9a-f]{64} \S+\n$/u)
        expect(fromSnapshot?.after).toBe(fromSnapshot?.before)
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 1_200_000 }
  )

  it.effect(
    "answers curl for an unlisted HTTPS host with a 403 that names it and says who can allow it, and the check's output with the same",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify } = yield* verificationsBehindAuthority

        const outcome = yield* verify(checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), []), {
          resolveChecks: () =>
            Effect.succeed({
              checks: [
                {
                  name: 'refused',
                  command:
                    'for try in 1 2; do curl --silent --show-error --include "https://unlisted.test/path?query=1"; done'
                },
                { name: 'pulled', command: `docker pull ${images.alpine}` }
              ]
            })
        })

        const text =
          "Kitman refused the connection to unlisted.test: it is not on the list of hosts and ports this work may reach. A person can allow it in the Workspace's or the Team's settings."

        const answer = `HTTP/1.1 403 Forbidden
Content-Type: text/plain; charset=utf-8
Content-Length: ${text.length + 1}
Connection: close
Kitman-Blocked-Host: unlisted.test

${text}
`

        expect(outcome.failureSummary).toBeUndefined()
        const [check, pulled] = outcome.evidence?.head.checks ?? []
        expect(check?.status).toBe('passed')
        expect(check?.outputTail?.replaceAll('\r', '')).toBe(`${answer}${answer}network_host_refused: ${text}\n`)
        expect(pulled?.status).toBe('failed')
        expect(pulled?.outputTail).toMatch(
          /request to https:\/\/mirror\.gcr\.io\S+ 403 Forbidden\nDocker was refused mirror\.gcr\.io.*network_host_refused: /su
        )
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    "has the Java and curl of a project's own image, which runs as a normal user, accept a certificate of the Runner's authority",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, held, host } = yield* verificationsBehindAuthority

        const get = `public class Get { public static void main(String[] args) throws Exception {
  System.out.println(new String(new java.net.URL(args[0]).openStream().readAllBytes()));
} }`

        const origin = yield* checkedOrigin({
          main: {
            'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({ sandbox: { image: '${images.jenkinsAgent}' } })
`,
            'Get.java': get
          },
          feature: {}
        })

        const outcome = yield* verify(checkedWork(origin, []), {
          resolveChecks: () =>
            Effect.succeed({
              checks: [
                { name: 'user', command: 'id --user --name' },
                { name: 'curl', command: `curl --fail --silent --show-error https://${host}/` },
                { name: 'java', command: `java Get.java https://${host}/` }
              ]
            })
        })

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'user', status: 'passed', outputTail: 'jenkins\n' },
          { name: 'curl', status: 'passed', outputTail: trustedAnswer },
          { name: 'java', status: 'passed', outputTail: expect.stringContaining(trustedAnswer) }
        ])
        // The snapshot's Environment may be removed first.
        expect(held.filter(({ kind }) => kind === 'check')).toEqual([{ kind: 'check', certificate: true, key: false }])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
