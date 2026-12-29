import { runCommand } from '@kitman/agent-runtime/command'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a server of the test's own, for the real fetch to download from
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeText } from './test-support'

/** Stands in for smolvm: answers `/health` on the socket `--listen` names, lists and deletes the machines `writeMachines` wrote, and holds its loopback port as smolvm does, over a socket file a killed one left. */
const engineProgram = (version: string) => `
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
const option = name => process.argv[process.argv.indexOf(name) + 1]
createServer(() => {}).listen(Number(option('--guest-rollout-port')), '127.0.0.1')
const socket = option('--listen').replace('unix://', '')
rmSync(socket, { force: true })
const machines = () => {
  try {
    return JSON.parse(readFileSync(option('--state-dir') + '/machines.json', 'utf8'))
  } catch {
    return []
  }
}
createServer((request, response) => {
  response.setHeader('content-type', 'application/json')
  if (request.url.endsWith('/machines')) return response.end(JSON.stringify({ machines: machines() }))
  const name = /\\/machines\\/([^/?]+)/.exec(request.url)?.[1]
  if (name !== undefined) {
    const found = machines().find(machine => machine.name === name)
    if (found === undefined) response.statusCode = 404
    if (request.method === 'DELETE')
      writeFileSync(option('--state-dir') + '/machines.json', JSON.stringify(machines().filter(machine => machine.name !== name)))
    return response.end(JSON.stringify(found ?? {}))
  }
  response.end(JSON.stringify({ status: 'ok', version: '${version}', pid: process.pid }))
}).listen(socket)
process.on('SIGTERM', () => process.exit(0))
`

/** A release archive laid out as smolvm's own, one directory holding the `smolvm` launcher. */
export const archiveOf = (directory: string, version: string, program = engineProgram(version)) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const name = `smolvm-${version}-linux`

    yield* fs.makeDirectory(`${directory}/${name}`, { recursive: true })
    yield* writeText(`${directory}/${name}/engine.mjs`, program)
    yield* writeText(
      `${directory}/${name}/smolvm`,
      `#!/bin/sh\nexec '${process.execPath}' "${'$'}{0%/*}/engine.mjs" "$@"\n`,
      { mode: 0o755 }
    )

    yield* runCommand('tar', ['-czf', `${directory}/${name}.tar.gz`, '-C', directory, name])

    return yield* fs.readFile(`${directory}/${name}.tar.gz`)
  })

/** Serves `archive` on this machine's loopback, counting its downloads. */
export const archiveServer = (archive: Uint8Array) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly url: string; readonly downloads: () => number; readonly close: () => void }>(resume => {
      let downloads = 0

      const server = createServer((_, response) => {
        downloads += 1
        response.end(archive)
      })

      server.listen(0, '127.0.0.1', () => {
        // SAFETY: a server listening on TCP has an AddressInfo.
        const { port } = server.address() as AddressInfo

        resume(
          Effect.succeed({
            url: `http://127.0.0.1:${port}/smolvm.tar.gz`,
            downloads: () => downloads,
            close: () => server.close()
          })
        )
      })
    }),
    server => Effect.sync(server.close)
  )

export const sha256 = (bytes: Uint8Array) => digestSha256(bytes, 'hex')

/** A machine as smolvm lists it: the Environment of a check of Run `runId`. */
export const machine = (runId: string, state: 'running' | 'paused' = 'running') => ({
  name: `env-${runId}`,
  state,
  labels: {
    'kitman.runner': 'runner-1',
    'kitman.kind': 'check',
    'kitman.run': runId,
    'kitman.work-unit': `unit-${runId}`
  }
})

type Machine = {
  readonly name: string
  readonly state: 'running' | 'paused'
  readonly labels: Readonly<Record<string, string>>
}

/** A Runner's spare Environment, as smolvm lists it. */
export const spareMachine: Machine = {
  name: 'env-spare',
  state: 'running',
  labels: { 'kitman.runner': 'runner-1', 'kitman.kind': 'spare' }
}

/** Has the Engine in `engineDirectory` list `machines`, which outlive it as VMs outlive smolvm. */
export const writeMachines = (engineDirectory: string, machines: readonly Machine[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = `${engineDirectory}/state/machines.json`

    yield* fs.makeDirectory(`${engineDirectory}/state`, { recursive: true })
    yield* writeText(`${file}.next`, encodeUnknownJsonStringSync(machines))
    yield* fs.rename(`${file}.next`, file)
  })
