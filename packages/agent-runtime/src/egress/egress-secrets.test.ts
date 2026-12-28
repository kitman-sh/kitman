import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import { createServer as createPlainServer, type Socket } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { freePort, listening, portOf } from '../half-close.test-support'
import { runnerAuthority } from '../runner-authority'
import { unixSocketsAllowed } from '../unix-sockets.test-support'
import { egressControl, EgressPolicyRefused } from './control'
import { type EgressOptions, startEgress } from './egress'
import { egressFilesIn } from './egress-files'
import { answerTo, clientHello, engineConnection, programConnection } from './fake-engine.test-support'
import { type EnvironmentPolicy, type EnvironmentSecrets, VmId } from './policy'
import type { Refusal } from './refusal'
import { signedFor, testAuthority } from './signed-for.test-support'
import { controlSocketOfVersion } from './version-before.test-support'

const vm = VmId.make('ab'.repeat(16))

const otherVm = VmId.make('cd'.repeat(16))

const work = { kind: 'program', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: 'repo-1' } as const

const reference = 'secret://team/API_TOKEN'

const otherReference = 'secret://team/OTHER_TOKEN'

const planted = 'kitman-planted-value-5b2e'

const upstreamAuthority = testAuthority('The upstream')

/** What answers each HTTP request, over TLS or not, with the whole request it got. */
const echo = (tls: boolean) =>
  Effect.gen(function* () {
    const received: string[] = []

    const answer = (socket: Socket) => {
      socket.on('error', () => socket.destroy())
      socket.on('data', bytes => {
        const request = bytes.toString('latin1')
        received.push(request)
        socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${request.length}\r\n\r\n${request}`)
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
      trusted: authority.certificate,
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
      send: (port: number, headers: string, from: string = vm, path = '/') =>
        Effect.scoped(
          Effect.gen(function* () {
            const socket = yield* programConnection(egress.port, to(port, from), {
              host: 'api.example',
              ca: authority.certificate
            })

            return yield* answerTo(
              socket,
              `GET ${path} HTTP/1.1\r\nHost: api.example\r\n${headers}\r\nConnection: close\r\n\r\n`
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
      expect(yield* engineConnection(egressPort, { ...to(7000), firstBytes: postgres })).toEqual({
        answer: 'deny',
        read: ''
      })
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

      // A program that connects by a name dials the address every name has in an Environment.
      yield* engineConnection(egressPort, {
        ...to(5432),
        to: { address: '198.18.0.2', port: 5432 },
        firstBytes: postgres
      })
      expect(refusals.at(-1)).toEqual({
        vm,
        host: 'api.example',
        port: 5432,
        reference,
        reason: 'secret_not_in_header'
      })

      // One that is for no Secret's host is refused as any other.
      yield* engineConnection(egressPort, { ...to(7001), firstBytes: postgres })
      expect(refusals.at(-1)).toEqual({ vm, port: 7001, reason: 'no_name' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('refuses a Secret host whose Environment trusts an authority it has no key of', () =>
    Effect.gen(function* () {
      const { control, policy, port: egressPort, refusals, to } = yield* startedEgress()

      yield* control.setPolicy(vm, {
        ...policy(['api.example'], { [reference]: { value: planted, hosts: ['api.example'] } }),
        trusted: upstreamAuthority.certPem
      })

      expect(yield* engineConnection(egressPort, { ...to(443), firstBytes: clientHello('api.example') })).toMatchObject(
        { answer: 'deny' }
      )
      expect(refusals).toEqual([{ vm, host: 'api.example', port: 443, reason: 'no_authority' }])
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
