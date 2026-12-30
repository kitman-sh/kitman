import { createMitmCA, disposeMitmCA, type MitmCA } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-ca.js'
import { secureContextFor } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-leaf.js'
import { serverTlsOn } from '@anthropic-ai/sandbox-runtime/dist/sandbox/tls-terminate-proxy.js'
import { type RefusedNetworkHost, refusedNetworkHostText, refusedNetworkHostTextForAgent } from '@kitman/core'
import * as Effect from 'effect/Effect'
import type { Socket } from 'node:net'
import { runnerAuthorityTrusted } from '../runner-authority'
import { isTls } from './destination'
import { readUntil } from './sockets'

export const blockedHostHeader = 'Kitman-Blocked-Host'

const maxHeadBytes = 16_384

const requestWithin = '10 seconds'

/** Unread input would turn the close into a reset, which discards an answer the program has yet to read. */
const readAnswerWithin = '5 seconds'

const headEnd = '\r\n\r\n'

const answerTo = (request: Buffer, refused: RefusedNetworkHost, toAgent: boolean) => {
  const text = `${toAgent ? refusedNetworkHostTextForAgent(refused) : refusedNetworkHostText(refused)}\n`

  const head = [
    'HTTP/1.1 403 Forbidden',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(text)}`,
    'Connection: close',
    `${blockedHostHeader}: ${refused.host}`
  ].join('\r\n')

  return `${head}${headEnd}${request.toString('latin1', 0, 5) === 'HEAD ' ? '' : text}`
}

/**
 * Answers the programs whose connections Egress refuses, over TLS with a certificate that one of the Runner's
 * authorities in the directory `authorities` signs for the host.
 */
export const refusalAnswers = (authorities: string) => {
  const signers = new Map<string, MitmCA>()

  const signerFor = (trusted: string | undefined) =>
    Effect.gen(function* () {
      const { certificate, key } = yield* runnerAuthorityTrusted(authorities, trusted)
      const known = signers.get(certificate)

      if (known !== undefined) return known
      const signer = yield* Effect.try(() => createMitmCA({ caCertPem: certificate, caKeyPem: key }))
      signers.set(certificate, signer)
      // It wrote a bundle to trust, which nothing here reads.
      yield* Effect.promise(() => disposeMitmCA(signer))

      return signer
    })

  /** The connection of `socket` once its TLS, which began with `received`, is ended here. */
  const withoutTls = (socket: Socket, received: Buffer, host: string, signer: MitmCA) =>
    Effect.sync(() => {
      const { tls } = serverTlsOn(
        socket,
        received,
        { ALPNProtocols: ['http/1.1'], secureContext: secureContextFor(signer, host) },
        () => {}
      )

      tls.on('error', () => socket.destroy())

      return tls
    })

  /**
   * Reads one request from `socket`, of which `received` came already, and answers it. It runs `accept` once it can.
   * `trusted` names the certificate the program's Environment trusts.
   */
  return ({
    socket,
    received,
    refused,
    trusted,
    toAgent,
    accept
  }: {
    readonly socket: Socket
    readonly received: Buffer
    readonly refused: RefusedNetworkHost
    readonly trusted: string | undefined
    /** The program is in an agent Step's Environment. */
    readonly toAgent: boolean
    readonly accept: Effect.Effect<void>
  }) =>
    Effect.gen(function* () {
      const signer = isTls(received) ? yield* signerFor(trusted) : undefined
      yield* accept

      const program = signer === undefined ? socket : yield* withoutTls(socket, received, refused.host, signer)

      const { bytes: request } = yield* readUntil(program, signer === undefined ? received : Buffer.alloc(0), read =>
        read.includes(headEnd) || read.length > maxHeadBytes ? true : undefined
      ).pipe(Effect.timeout(requestWithin))

      yield* Effect.callback<void>(resume => {
        if (socket.destroyed) return resume(Effect.void)
        socket.once('close', () => resume(Effect.void))
        program.end(answerTo(request, refused, toAgent))
        program.resume()
      }).pipe(Effect.timeoutOption(readAnswerWithin))
    }).pipe(
      // It left, sent no request, or does not trust the certificate.
      Effect.catchTag(['StoppedSending', 'TimeoutError'], () => Effect.void),
      Effect.catch(({ message }) =>
        Effect.logWarning('egress_refusal_unanswered', { host: refused.host, reason: message })
      )
    )
}
