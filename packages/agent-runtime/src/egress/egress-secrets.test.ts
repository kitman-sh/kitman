import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import { createServer as createPlainServer, type Socket } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { freePort, listening, portOf } from '../half-close.test-support'
import { certificateId, runnerAuthority } from '../runner-authority'
import { unixSocketsAllowed } from '../unix-sockets.test-support'
import { egressControl, EgressPolicyRefused } from './control'
import { type EgressOptions, startEgress } from './egress'
import { egressFilesIn } from './egress-files'
import { answerTo, clientHello, engineConnection, programConnection } from './fake-engine.test-support'
import { type EnvironmentPolicy, type EnvironmentSecrets, VmId } from './policy'
import type { Refusal } from './refusal'
import { signedFor, testAuthority } from './signed-for.test-support'
import { connectedTo } from './upstream'
import { controlSocketOfVersion } from './version-before.test-support'

const vm = VmId.make('ab'.repeat(16))

const otherVm = VmId.make('cd'.repeat(16))

const work = { kind: 'program', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: 'repo-1' } as const

const reference = 'secret://team/API_TOKEN'

const otherReference = 'secret://team/OTHER_TOKEN'

const planted = 'kitman-planted-value-5b2e'

const upstreamAuthority = testAuthority('The upstream')

/** What answers each HTTP request, over TLS or not, with the whole request it got. */
const echo = (tls: boolean, fields = '') =>
  Effect.gen(function* () {
    const received: string[] = []

    const answer = (socket: Socket) => {
      socket.on('error', () => socket.destroy())
      socket.on('data', bytes => {
        const request = bytes.toString('latin1')
        received.push(request)
        socket.write(`HTTP/1.1 200 OK\r\n${fields}Content-Length: ${request.length}\r\n\r\n${request}`)
      })
    }

    const server = tls
      ? createTlsServer(signedFor(upstreamAuthority, 'api.example'), answer)
      : createPlainServer(answer)

    return { port: yield* Effect.flatMap(listening(server), portOf), received }
  })

const startedEgress = (given: Partial<EgressOptions> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kegr-' })
    const authorities = `${directory}/authorities`
    const authority = yield* runnerAuthority(authorities)
    const files = egressFilesIn(`${directory}/egress`)
    const refusals: Refusal[] = []

    const egress = yield* startEgress({
      files,
      port: yield* freePort,
      authorities,
      addressGuard: { allowedDomains: ['127.0.0.1'] },
      lookup: () => Effect.succeed(['127.0.0.1']),
      upstreamCA: upstreamAuthority.certPem,
      report: refusal => Effect.sync(() => void refusals.push(refusal)),
      ...given
    })

    const policy = (allowed: readonly string[], secrets: EnvironmentSecrets): EnvironmentPolicy => ({
      allowed,
      blocked: [],
      work,
      trusts: certificateId(authority.certificate),
      secrets
    })

    const control = egressControl(files.socket)

    const to = (port: number, from: string = vm) => ({
      token: egress.token,
      vm: from,
      to: { address: '203.0.113.7', port }
    })

    return {
      ...egress,
      files,
      authority,
      refusals,
      policy,
      control,
      /** The answer to one request with `headers` that a VM sends to `api.example` over TLS. */
      send: (port: number, headers: string, from: string = vm, path = '/', method = 'GET', body = '') =>
        Effect.scoped(
          Effect.gen(function* () {
            const socket = yield* programConnection(egress.port, to(port, from), {
              host: 'api.example',
              ca: authority.certificate
            })

            return yield* answerTo(
              socket,
              `${method} ${path} HTTP/1.1\r\nHost: api.example\r\n${headers}\r\nConnection: close\r\n\r\n${body}`
            )
          })
        ),
      to
    }
  })

const bearer = `Authorization: Bearer ${reference}`

describe.skipIf(!unixSocketsAllowed)("Egress with an Environment's Secrets", () => {
  it.live('swaps a reference in a header over HTTPS to its own host, and leaves a body as it is', () =>
    Effect.gen(function* () {
      const { port, received } = yield* echo(true)
      const { control, policy, refusals, send } = yield* startedEgress()
      yield* control.setPolicy(vm, policy(['api.example'], { [reference]: { value: planted, hosts: ['api.example'] } }))

      const answer = yield* send(port, bearer)
      expect(answer).toMatch(/^HTTP\/1\.1 200 /u)
      expect(received.join('')).toContain(`Bearer ${planted}`)
      expect(received.join('')).not.toContain(reference)
      expect(refusals).toEqual([])
      expect(yield* control.secretRefusals(vm)).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live("refuses a reference copied from another Environment, and never sends that one's value", () =>
    Effect.gen(function* () {
      const { port, received } = yield* echo(true)
      const { control, policy, refusals, send } = yield* startedEgress()
      yield* control.setPolicy(vm, policy(['api.example'], { [reference]: { value: planted, hosts: ['api.example'] } }))
      yield* control.setPolicy(
        otherVm,
        policy(['api.example'], { [otherReference]: { value: 'its own', hosts: ['api.example'] } })
      )

      expect(yield* send(port, bearer, otherVm)).toMatch(/^HTTP\/1\.1 403 /u)
      expect(yield* send(port, bearer, otherVm)).toMatch(/unknown or revoked/u)
      expect(received).toEqual([])
      expect(refusals).toEqual([{ vm: otherVm, host: 'api.example', port, reference, reason: 'secret_refused' }])
      expect(yield* control.secretRefusals(otherVm)).toMatchObject([
        {
          reason: 'secret_refused',
          reference,
          host: 'api.example',
          port,
          detail: 'The reference is unknown or revoked.'
        }
      ])
      expect(yield* control.secretRefusals(vm)).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('refuses the next request once a Secret is revoked, also on a connection that is open', () =>
    Effect.gen(function* () {
      const { port, received } = yield* echo(true)
      const { authority, control, policy, port: egressPort, to } = yield* startedEgress()
      const hosts = ['api.example']
      yield* control.setPolicy(vm, policy(hosts, { [reference]: { value: planted, hosts } }))
      const request = `GET / HTTP/1.1\r\nHost: api.example\r\n${bearer}\r\n\r\n`

      const socket = yield* programConnection(egressPort, to(port), {
        host: 'api.example',
        ca: authority.certificate
      })

      expect(yield* answerTo(socket, request, planted)).toMatch(/^HTTP\/1\.1 200 /u)
      yield* control.setPolicy(vm, policy(hosts, { [reference]: { hosts } }))
      expect(yield* answerTo(socket, request, 'revoked')).toMatch(/^HTTP\/1\.1 403 /u)
      expect(received).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('refuses a reference in a URL and in the clear, and passes requests without one', () =>
    Effect.gen(function* () {
      const secure = yield* echo(true)
      const plain = yield* echo(false)
      const { control, policy, port: egressPort, refusals, send, to } = yield* startedEgress()
      yield* control.setPolicy(vm, policy(['api.example'], { [reference]: { value: planted, hosts: ['api.example'] } }))

      expect(yield* send(secure.port, 'Accept: */*', vm, `/?token=${reference}`)).toMatch(/^HTTP\/1\.1 403 /u)
      expect(yield* send(secure.port, 'Accept: */*')).toMatch(/^HTTP\/1\.1 200 /u)

      const inTheClear = (header: string) =>
        Effect.map(
          engineConnection(egressPort, {
            ...to(plain.port),
            firstBytes: `GET / HTTP/1.1\r\nHost: api.example\r\n${header}\r\n\r\n`
          }),
          ({ read }) => read
        )

      expect(yield* inTheClear(bearer)).toMatch(/^HTTP\/1\.1 403 [^]*only over HTTPS/u)
      expect(plain.received).toEqual([])
      expect(refusals.map(({ port, reason }) => [port, reason])).toEqual([
        [secure.port, 'secret_refused'],
        [plain.port, 'secret_refused']
      ])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('sends on one request of a connection in the clear, and nothing after its body', () =>
    Effect.gen(function* () {
      const { port, received } = yield* echo(false)
      const { control, policy, port: egressPort, to } = yield* startedEgress()
      yield* control.setPolicy(vm, policy(['api.example'], { [reference]: { value: planted, hosts: ['api.example'] } }))
      const next = `GET /next HTTP/1.1\r\nHost: api.example\r\n${bearer}\r\n\r\n`

      const sent = (fields: string, body: string) =>
        Effect.gen(function* () {
          received.length = 0
          const request = `POST / HTTP/1.1\r\nHost: api.example\r\n${fields}\r\n\r\n${body}`
          const socket = yield* programConnection(egressPort, { ...to(port), firstBytes: request + next })
          socket.write(next)
          yield* Effect.sleep('200 millis')

          return received.join('')
        }).pipe(Effect.scoped)

      const counted = yield* sent('Content-Length: 5', 'hello')
      expect(counted).toMatch(/Connection: close\r\n\r\nhello$/u)
      const chunked = yield* sent('Transfer-Encoding: chunked', '5\r\nhello\r\n0\r\n\r\n')
      expect(chunked).toMatch(/\r\n\r\n5\r\nhello\r\n0\r\n\r\n$/u)
      expect(yield* sent('Transfer-Encoding: chunked', 'no size\r\n')).toBe('')

      const parted = yield* programConnection(egressPort, {
        ...to(port),
        firstBytes: 'POST / HTTP/1.1\r\nHost: api.example\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhel'
      })

      expect(yield* answerTo(parted, 'lo\r\nno size\r\n')).not.toContain('no size')
      const upgrading = yield* sent('Connection: Upgrade\r\nUpgrade: websocket', '')
      expect(upgrading).toMatch(/^POST \/ HTTP\/1\.1\r\nHost: api\.example\r\nConnection: close\r\n\r\n$/u)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('sends nothing of a request in the clear to a Secret host whose head did not come whole', () =>
    Effect.gen(function* () {
      const { port, received } = yield* echo(false)

      const {
        control,
        policy,
        port: egressPort,
        refusals,
        to
      } = yield* startedEgress({
        nameWithin: '300 millis',
        connect: (_, port) => connectedTo('127.0.0.1', port)
      })

      yield* control.setPolicy(vm, {
        ...policy([], { [reference]: { value: planted, hosts: ['10.1.2.3'] } }),
        privateHosts: [`10.1.2.3:${port}`]
      })

      const sending = (firstBytes: string) =>
        engineConnection(egressPort, { ...to(port), to: { address: '10.1.2.3', port }, firstBytes })

      yield* sending('GET / HTTP/1.1\r\nAccept: */*\r\n')
      yield* sending(`GET / HTTP/1.1\r\nX-Long: ${'a'.repeat(17_000)}`)
      expect(received).toEqual([])
      expect(refusals.map(({ host, reason }) => [host, reason])).toEqual([1, 2].map(() => ['10.1.2.3', 'no_name']))
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('leaves the TLS to every other host alone, also in an Environment with Secrets', () =>
    Effect.gen(function* () {
      const { port } = yield* echo(true)
      const { control, policy, port: egressPort, to } = yield* startedEgress()

      yield* control.setPolicy(vm, policy(['api.example'], { [reference]: { value: planted, hosts: ['its.example'] } }))

      const socket = yield* programConnection(egressPort, to(port), {
        host: 'api.example',
        ca: upstreamAuthority.certPem
      })

      expect(yield* answerTo(socket, `GET / HTTP/1.1\r\nHost: api.example\r\n${bearer}\r\n\r\n`, reference)).toContain(
        reference
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('names the Secret of a connection to its host that is not HTTP, in TLS and outside it', () =>
    Effect.gen(function* () {
      const { port } = yield* echo(true)
      const { authority, control, policy, port: egressPort, refusals, to } = yield* startedEgress()
      const postgres = '\0\0\0\u0008\u0004\u00d2\u0016\u002f'

      yield* control.setPolicy(
        vm,
        policy(['api.example'], {
          [reference]: { value: planted, hosts: ['api.example'] },
          [otherReference]: { value: 'its own', hosts: ['db.example:7000'] }
        })
      )

      const socket = yield* programConnection(egressPort, to(port), {
        host: 'api.example',
        ca: authority.certificate
      })

      yield* answerTo(socket, postgres)
      yield* Effect.retry(
        Effect.suspend(() => (refusals.length === 1 ? Effect.void : Effect.fail('not yet'))),
        Schedule.max([Schedule.spaced('20 millis'), Schedule.recurs(100)])
      )
      expect(refusals).toEqual([{ vm, host: 'api.example', port, reference, reason: 'secret_not_in_header' }])

      // Outside TLS nothing names the host, so its port or its address does.
      const byName = (port: number) => ({ ...to(port), to: { address: '198.18.0.2', port }, firstBytes: postgres })
      expect(yield* engineConnection(egressPort, byName(7000))).toEqual({ answer: 'deny', read: '' })
      expect(
        yield* engineConnection(egressPort, {
          ...to(7001),
          to: { address: '127.0.0.1', port: 7001 },
          firstBytes: postgres
        })
      ).toEqual({ answer: 'deny', read: '' })
      expect(refusals.slice(1)).toEqual([
        { vm, host: 'db.example', port: 7000, reference: otherReference, reason: 'secret_not_in_header' },
        { vm, host: 'api.example', port: 7001, reference, reason: 'secret_not_in_header' }
      ])

      // Every name has the same address, so one at a database's port may be for the Secret's host or for any other.
      yield* engineConnection(egressPort, byName(5432))
      expect(refusals.at(-1)).toEqual({ vm, port: 5432, reason: 'no_name' })
      const kept = yield* control.secretRefusals(vm)
      expect(kept.at(-1)).toMatchObject({ port: 5432, reference, reason: 'secret_not_in_header' })
      expect(kept.map(({ host }) => host)).toEqual(['api.example', 'db.example', 'api.example', undefined])

      // One that is for no Secret's host is refused as any other, also at a port that a Secret's host names.
      for (const port of [7000, 7001]) {
        yield* engineConnection(egressPort, { ...to(port), firstBytes: postgres })
        expect(refusals.at(-1)).toEqual({ vm, port, reason: 'no_name' })
      }

      expect(yield* control.secretRefusals(vm)).toHaveLength(4)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('refuses a Secret host whose Environment trusts an authority it has no key of', () =>
    Effect.gen(function* () {
      const { control, policy, port: egressPort, refusals, to } = yield* startedEgress()

      yield* control.setPolicy(vm, {
        ...policy(['api.example'], { [reference]: { value: planted, hosts: ['api.example'] } }),
        trusts: certificateId(upstreamAuthority.certPem)
      })

      expect(yield* engineConnection(egressPort, { ...to(443), firstBytes: clientHello('api.example') })).toMatchObject(
        { answer: 'deny' }
      )
      expect(refusals).toEqual([{ vm, host: 'api.example', port: 443, reason: 'no_authority' }])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('sends a reference of one image repository there alone, and to no endpoint that issues tokens', () =>
    Effect.gen(function* () {
      const { port, received } = yield* echo(true)
      const { control, policy, send } = yield* startedEgress()
      const hosts = ['api.example']
      yield* control.setPolicy(vm, policy(hosts, { [reference]: { value: planted, hosts, repository: 'acme/app' } }))
      const asking = (method: string, path: string) => send(port, bearer, vm, path, method)

      for (const [method, path] of [
        ['GET', '/v2/'],
        ['HEAD', '/v2/acme/app/blobs/sha256:0a'],
        ['POST', '/v2/acme/app/blobs/uploads/'],
        ['PATCH', '/v2/acme/app/blobs/uploads/1?_state=x'],
        ['PUT', '/v2/acme/app/manifests/v1'],
        ['DELETE', '/v2/acme/app/blobs/uploads/1']
      ] as const)
        expect(yield* asking(method, path)).toMatch(/^HTTP\/1\.1 200 /u)

      expect(received).toHaveLength(6)
      expect(received.join('')).not.toContain(reference)

      for (const [method, path, why] of [
        ['PUT', '/v2/acme/other/manifests/v1', 'not in acme/other'],
        ['PUT', '/v2/acme/app/below/manifests/v1', 'not in acme/app/below'],
        ['PUT', '/v2/acme/app/%2e%2e/other/manifests/v1', 'dot segments'],
        ['PUT', '/v2/acme/other/manifests/..%2F..%2F..%2Facme%2Fapp%2Fmanifests%2Fv1', 'encoded slashes'],
        ['PUT', '/v2/acme/other/../app/manifests/v1', 'dot segments'],
        ['PUT', '/v2/acme/app/manifests/%252e%252e', 'encoded slashes'],
        ['PUT', '/v2//acme/app/manifests/v1', 'empty segments'],
        ['GET', '/token?scope=repository:acme/other:pull,push', 'not in acme/other'],
        ['GET', '/token?scope=repository%3Aacme%2Fapp%3Apull%2Cdelete', 'not delete'],
        ['GET', '/token?scope=registry:catalog:*', 'no token'],
        ['GET', '/token?scope=repository:acme/app:pull,push', 'no token'],
        ['GET', '/v2/_catalog', 'no token'],
        ['DELETE', '/v2/acme/app/manifests/v1', 'not delete']
      ] as const) {
        const answer = yield* asking(method, path)
        expect(answer).toMatch(/^HTTP\/1\.1 403 /u)
        expect(answer).toContain('acme/app')
        expect(answer).toContain(why)
      }

      for (const headers of [
        `X-Forwarded-Host: ${reference}`,
        `${bearer}\r\nForwarded: host=${reference}`,
        `Authorization: Basic ${btoa(`user:${reference}`)}`,
        `Authorization: Bearer ${reference}, ${reference}`
      ]) {
        const answer = yield* send(port, headers, vm, '/v2/acme/app/blobs/uploads/', 'POST')
        expect(answer).toMatch(/^HTTP\/1\.1 403 /u)
        expect(answer).toContain('only as the Bearer token of an Authorization header')
      }

      expect(received).toHaveLength(6)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('keeps the digest of each image pushed with a reference of its repository', () =>
    Effect.gen(function* () {
      const digest = `sha256:${'a'.repeat(64)}`
      const other = `sha256:${'b'.repeat(64)}`
      const named = yield* echo(true, `Docker-Content-Digest: ${digest}\r\n`)
      const unnamed = yield* echo(true)
      const { control, policy, send } = yield* startedEgress()
      const hosts = ['api.example']
      yield* control.setPolicy(vm, policy(hosts, { [reference]: { value: planted, hosts, repository: 'acme/app' } }))
      yield* send(named.port, bearer, vm, '/v2/acme/app/manifests/V1', 'PUT')
      yield* send(named.port, bearer, vm, '/v2/acme/app/manifests/V1', 'PUT')
      yield* send(named.port, bearer, vm, '/v2/acme/app/manifests/read', 'GET')
      yield* send(named.port, 'Accept: */*', vm, '/v2/acme/app/manifests/anonymous', 'PUT')
      yield* send(unnamed.port, bearer, vm, `/v2/acme/app/manifests/${other}`, 'PUT')
      yield* send(unnamed.port, bearer, vm, '/v2/acme/app/manifests/unknown', 'PUT')

      expect(yield* control.pushedImages(vm)).toEqual([
        { host: `api.example:${named.port}`, repository: 'acme/app', tag: 'V1', digest },
        { host: `api.example:${unnamed.port}`, repository: 'acme/app', digest: other }
      ])
      expect(yield* control.pushedImages(otherVm)).toEqual([])
      yield* control.removePolicy(vm)
      expect(yield* control.pushedImages(vm)).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live("gives a repository's reference to no Egress from before it held one to its repository", () =>
    Effect.gen(function* () {
      const { control, files, policy } = yield* startedEgress()
      const hosts = ['api.example']
      const socket = `${files.directory}/before.sock`
      yield* controlSocketOfVersion({ socket, egress: files.socket, control: 2, swapsSecrets: true })
      const before = egressControl(socket)

      const refused = yield* Effect.flip(
        before.setPolicy(vm, policy(hosts, { [reference]: { value: planted, hosts, repository: 'acme/app' } }))
      )

      expect(refused).toBeInstanceOf(EgressPolicyRefused)
      expect(yield* control.policy(vm)).toBeUndefined()
      yield* before.setPolicy(vm, policy(hosts, { [reference]: { value: planted, hosts } }))
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live("sends a GitLab agent's plain comment as it was written, and nothing of one with a quick action", () =>
    Effect.gen(function* () {
      const { port, received } = yield* echo(true)
      const { control, policy, send } = yield* startedEgress()
      const hosts = ['api.example']
      yield* control.setPolicy(vm, policy(hosts, { [reference]: { value: planted, hosts, use: 'gitlab_agent' } }))
      const notes = '/api/v4/projects/acme%2Fplatform/merge_requests/7/notes'

      const commenting = (framing: string, body: string) =>
        send(
          port,
          `Private-Token: ${reference}\r\nContent-Type: application/json\r\n${framing}`,
          vm,
          notes,
          'POST',
          body
        )

      const sized = (body: string) => commenting(`Content-Length: ${body.length}`, body)

      const chunked = (...chunks: readonly string[]) =>
        commenting(
          'Transfer-Encoding: chunked',
          [...chunks, ''].map(chunk => `${chunk.length.toString(16)}\r\n${chunk}\r\n`).join('')
        )

      expect(yield* sized('{"body":"Fine."}')).toMatch(/^HTTP\/1\.1 200 /u)
      expect(received.join('')).toContain(planted)
      expect(received.join('')).toContain('{"body":"Fine."}')
      received.length = 0

      for (const refused of [yield* sized('{"body":"/approve"}'), yield* chunked('{"body":"Fine.\\n', '/merge"}')]) {
        expect(refused).toMatch(/^HTTP\/1\.1 403 /u)
        expect(refused).toContain('quick action')
      }

      expect(yield* sized(`{"body":"${'a'.repeat(1024 * 1024)}"}`)).toMatch(/^HTTP\/1\.1 403 /u)
      expect(yield* send(port, bearer, vm, '/api/v4/projects/1/merge_requests/7/merge', 'PUT')).toMatch(
        /^HTTP\/1\.1 403 /u
      )
      expect(received.join('')).toBe('')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live("gives a GitLab agent's reference to no Egress from before it held one to a use", () =>
    Effect.gen(function* () {
      const { control, files, policy } = yield* startedEgress()
      const hosts = ['api.example']
      const socket = `${files.directory}/before.sock`
      yield* controlSocketOfVersion({ socket, egress: files.socket, control: 2, swapsSecrets: true })

      const refused = yield* Effect.flip(
        egressControl(socket).setPolicy(
          vm,
          policy(hosts, { [reference]: { value: planted, hosts, use: 'gitlab_agent' } })
        )
      )

      expect(refused).toBeInstanceOf(EgressPolicyRefused)
      expect(refused.message).toContain('GitLab')
      expect(yield* control.policy(vm)).toBeUndefined()
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live("keeps a Secret's value in no message, and out of an Egress from before it swapped one", () =>
    Effect.gen(function* () {
      const { control, files, policy } = yield* startedEgress()
      const held = policy(['*'], { [reference]: { value: planted, hosts: ['api.example'] } })
      const refused = yield* Effect.flip(control.setPolicy(vm, held))
      expect(refused).toBeInstanceOf(EgressPolicyRefused)
      expect(refused.message).not.toContain(planted)

      const socket = `${files.directory}/before.sock`
      yield* controlSocketOfVersion({ socket, egress: files.socket })
      const before = egressControl(socket)
      expect(yield* Effect.flip(before.setPolicy(vm, { ...held, allowed: [] }))).toBeInstanceOf(EgressPolicyRefused)
      expect(yield* control.policy(vm)).toBeUndefined()
    }).pipe(Effect.provide(BunServices.layer))
  )
})
