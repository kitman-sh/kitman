import type { EgressFiles } from '@kitman/agent-runtime/egress/egress-files'
import type { EngineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { runnerSliceName } from '@kitman/agent-runtime/runner-slice'
import { defaultRunnerSettings } from '@kitman/core'
import { decodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a server of the test's own, outside any Effect
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import { storeAgentCredential } from './auth'
import { systemctl } from './engine-service.test-support'
import { generateAgentKeyPair } from './mcp-auth'
import { stopSliceIfEmpty } from './systemd-owner-cleanup.test-support'

const Reported = Schema.Struct({ problems: Schema.NonEmptyArray(Schema.Struct({ code: Schema.String })) })

/** What Kitman answers a shared Runner whose checks run in `vm`. */
const runnerJson = (id: string) =>
  encodeUnknownJsonStringSync({
    id,
    workspaceId: 'ws-1',
    agentIdentityId: 'agent-1',
    credentialHostId: 'host-1',
    ownership: { kind: 'team', teamId: 'team-1' },
    teamGrantIds: [],
    name: 'under-test',
    status: 'active',
    state: { kind: 'online' },
    credentialStatus: 'active',
    labels: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    settings: { ...defaultRunnerSettings(false), sandbox: 'srt', checkSandbox: 'vm' }
  })

/**
 * `kitman runner start` for Runner `runnerId` on that Engine and Egress, run as its service. Its machine has no
 * `herdr-core`, which it finds once it has started and stopped its test VM: it then keeps trying to report that to a
 * Kitman of the test's own, and runs no work.
 */
export const runnerService = Effect.fnUntraced(function* (
  runnerId: string,
  files: { readonly engine: EngineFiles; readonly egress: EgressFiles }
) {
  const fs = yield* FileSystem.FileSystem
  const runtime = yield* Config.String('XDG_RUNTIME_DIR')
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'krun-' })
  const data = `${home}/.kitman/runner/data`
  const unit = `kitman-runner-${runnerId}.service`
  const reports: (readonly string[])[] = []

  const answer = (request: IncomingMessage, response: ServerResponse) => {
    const parts: Buffer[] = []
    request.on('data', part => parts.push(part))
    request.on('end', () => {
      const text = Buffer.concat(parts).toString('utf8')
      const said = text.startsWith('{') ? decodeJsonStringSync(text) : undefined
      const reported = Schema.is(Reported)(said)

      if (reported) reports.push(said.problems.map(({ code }) => code))
      response.writeHead(reported ? 503 : 200, { 'content-type': 'application/json' })
      response.end(runnerJson(runnerId))
    })
  }

  const apiUrl = `http://127.0.0.1:${yield* portOf(yield* listening(createServer(answer)))}`

  yield* storeAgentCredential(
    apiUrl,
    `herdr-runner:${runnerId}`,
    { agentId: 'agent-1', hostId: 'host-1', ...(yield* generateAgentKeyPair) },
    `${home}/.config/kitman/auth.json`
  )

  for (const [service, name, directory] of [
    ['engine', 'engines', files.engine.directory],
    ['egress', 'egress', files.egress.directory]
  ] as const) {
    yield* fs.makeDirectory(`${data}/${name}`, { recursive: true, mode: 0o700 })
    yield* fs.symlink(directory, `${data}/${name}/${runnerId}`)
    yield* fs.makeDirectory(`${home}/.config/systemd/user`, { recursive: true })
    yield* fs.symlink(
      `${runtime}/systemd/user/kitman-${service}-${runnerId}.service`,
      `${home}/.config/systemd/user/kitman-${service}-${runnerId}.service`
    )
  }

  const environment = [`HOME=${home}`, 'PATH=/usr/bin:/bin', `XDG_RUNTIME_DIR=${runtime}`]

  const command = [
    process.execPath,
    `${import.meta.dirname}/index.ts`,
    'runner',
    'start',
    runnerId,
    '--api-url',
    apiUrl
  ]

  yield* Effect.acquireRelease(
    Effect.gen(function* () {
      yield* fs.writeFileString(
        `${runtime}/systemd/user/${unit}`,
        [
          '[Service]',
          `Slice=${runnerSliceName(runnerId)}`,
          `ExecStart=/usr/bin/env -i ${[...environment, ...command].join(' ')}`,
          `WorkingDirectory=${home}`,
          'SuccessExitStatus=130',
          ''
        ].join('\n')
      )
      yield* systemctl('daemon-reload')
      yield* systemctl('start', unit)
    }),
    () =>
      Effect.gen(function* () {
        yield* Effect.ignore(systemctl('stop', unit))
        yield* Effect.ignore(fs.remove(`${runtime}/systemd/user/${unit}`, { force: true }))
        yield* Effect.ignore(systemctl('daemon-reload'))
        yield* Effect.ignore(stopSliceIfEmpty(runnerId))
      })
  )

  const pid = Effect.map(systemctl('show', '--property=MainPID', '--value', unit), printed => printed.trim())

  /** The codes of the Problems the Runner reports next, once it has started. */
  const reported = Effect.suspend(() => {
    const seen = reports.length

    return Effect.sync(() => reports[seen]).pipe(
      Effect.flatMap(Effect.fromNullishOr),
      Effect.retry(Schedule.spaced('100 millis')),
      Effect.timeout('2 minutes')
    )
  })

  yield* reported

  return { pid, reported, restart: systemctl('restart', unit) }
})
