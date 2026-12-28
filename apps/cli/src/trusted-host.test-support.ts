import { runCommand } from '@kitman/agent-runtime/command'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import type { RunnerAuthority } from '@kitman/agent-runtime/runner-authority'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the host is a real TLS server
import { createServer } from 'node:https'

export const trustedAnswer = 'answer-behind-the-authority'

/** An image of one file, as a registry serves it. */
const servedImage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-served-image-' })
  yield* fs.writeFileString(`${directory}/served`, 'served')
  yield* runCommand('tar', ['-C', directory, '-cf', `${directory}/layer.tar`, 'served'])
  const layer = Buffer.from(yield* fs.readFile(`${directory}/layer.tar`))
  const digestOf = (bytes: Buffer) => `sha256:${digestSha256(bytes, 'hex')}`

  const config = Buffer.from(
    encodeUnknownJsonStringSync({
      architecture: process.arch === 'x64' ? 'amd64' : process.arch,
      os: 'linux',
      config: {},
      rootfs: { type: 'layers', diff_ids: [digestOf(layer)] }
    })
  )

  const manifestType = 'application/vnd.oci.image.manifest.v1+json'

  const manifest = Buffer.from(
    encodeUnknownJsonStringSync({
      schemaVersion: 2,
      mediaType: manifestType,
      config: {
        mediaType: 'application/vnd.oci.image.config.v1+json',
        digest: digestOf(config),
        size: config.byteLength
      },
      layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: digestOf(layer), size: layer.byteLength }]
    })
  )

  return {
    digest: digestOf(manifest),
    answers: new Map([
      ['/v2/', { type: 'application/json', body: Buffer.from('{}') }],
      ['/v2/served/manifests/latest', { type: manifestType, body: manifest }],
      [`/v2/served/manifests/${digestOf(manifest)}`, { type: manifestType, body: manifest }],
      ...[config, layer].map(
        blob => [`/v2/served/blobs/${digestOf(blob)}`, { type: 'application/octet-stream', body: blob }] as const
      )
    ])
  }
})

/**
 * An HTTPS server for `host` behind a certificate that `authority` signed. It answers `trustedAnswer`, lists the refs of
 * a git repository at `/repository.git`, and is a registry with the image `served`.
 */
export const hostBehindAuthority = Effect.fnUntraced(function* (host: string, authority: RunnerAuthority) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-trusted-host-' })
  const file = (name: string) => `${directory}/${name}`

  yield* fs.writeFileString(file('authority.pem'), `${authority.certificate}${authority.key}`, { mode: 0o600 })

  const request = 'req -x509 -newkey rsa:2048 -nodes -days 1'.split(' ')

  yield* runCommand('openssl', [
    ...request,
    '-subj',
    `/CN=${host}`,
    '-addext',
    `subjectAltName=DNS:${host}`,
    '-addext',
    'basicConstraints=critical,CA:FALSE',
    '-CA',
    file('authority.pem'),
    '-CAkey',
    file('authority.pem'),
    '-keyout',
    file('key.pem'),
    '-out',
    file('cert.pem')
  ])

  const { answers, digest } = yield* servedImage

  const server = yield* listening(
    createServer(
      { key: yield* fs.readFileString(file('key.pem')), cert: yield* fs.readFileString(file('cert.pem')) },
      ({ method, url = '' }, response) => {
        if (url.startsWith('/repository.git/info/refs')) {
          response.end(`${'1'.repeat(40)}\trefs/heads/main\n`)

          return
        }

        const found = answers.get(url)

        if (found === undefined) {
          response.writeHead(url.startsWith('/v2/') ? 404 : 200).end(trustedAnswer)

          return
        }

        response.writeHead(200, {
          'content-type': found.type,
          'content-length': found.body.byteLength,
          'docker-content-digest': `sha256:${digestSha256(found.body, 'hex')}`
        })
        response.end(method === 'HEAD' ? undefined : found.body)
      }
    )
  )

  return { port: yield* portOf(server), digest }
})
