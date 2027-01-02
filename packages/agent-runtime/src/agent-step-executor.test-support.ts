// oxlint-disable-next-line effecttsgo/node-builtin-import -- git http-backend is a CGI program a plain HTTP server runs
import { spawn } from 'node:child_process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as BunServices from '@effect/platform-bun/BunServices'
import { type AgentStepWorkUnit, type WorkUnitHeartbeatResult } from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Predicate from 'effect/Predicate'
import * as Queue from 'effect/Queue'
import * as Schedule from 'effect/Schedule'
import * as TestClock from 'effect/testing/TestClock'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  agentStepExecutor as stepExecutorOf,
  type StepCheckpoints,
  type StepCheckpointValue
} from './agent-step-executor'
import { runCommand } from './command'

export const services = Layer.merge(BunServices.layer, Compression.layer)

/** Each fake agent here starts its Harness first, unless a test runs the executor through `stepExecutorOf` itself. */
export const agentStepExecutor = (input: Parameters<typeof stepExecutorOf>[0]) =>
  stepExecutorOf({
    ...input,
    runAgent: (unit, worktree, session, steered, refused, launched, outOfMemory) =>
      Effect.andThen(launched, input.runAgent(unit, worktree, session, steered, refused, launched, outOfMemory))
  })

/** A bare origin repository with one commit on `main`, standing in for the forge. */
export const forge = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-step-seed-' })
  const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-step-origin-' })
  const git = (...args: string[]) => runCommand('git', ['-C', seed, ...args])

  yield* git('init', '--initial-branch', 'main')
  yield* fs.writeFileString(`${seed}/README.md`, 'hello\n')
  yield* git('add', 'README.md')
  yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '-m', 'init')
  yield* runCommand('git', ['clone', '--bare', seed, origin])

  return origin
})

/** Serves `origin` as the forge `work` names, answering 401 to the first `refusals` transfers `refuses` picks. */
export const forgeRefusing = (origin: string, refusals: number, refuses: (args: readonly string[]) => boolean) =>
  Effect.gen(function* () {
    const real = yield* ChildProcessSpawner.ChildProcessSpawner
    const passwords: (string | undefined)[] = []
    let asked = 0

    const spawner = ChildProcessSpawner.make(command => {
      const header = Predicate.isTagged(command, 'StandardCommand')
        ? command.options.env?.['GIT_CONFIG_VALUE_0']
        : undefined

      if (!Predicate.isTagged(command, 'StandardCommand') || !Predicate.isString(header)) return real.spawn(command)

      if (refuses(command.args.filter(Predicate.isString))) {
        asked += 1
        passwords.push(atob(header.replace('Authorization: Basic ', '')).split(':')[1])

        if (asked <= refusals)
          return real.spawn(
            ChildProcess.make('sh', [
              '-c',
              `echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2; exit 128`
            ])
          )
      }

      return real.spawn(
        ChildProcess.make(command.command, command.args, {
          ...command.options,
          env: {
            ...command.options.env,
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_1: `url.${origin}.insteadOf`,
            GIT_CONFIG_VALUE_1: 'https://github.com/kitman/demo.git'
          }
        })
      )
    })

    return { asked: () => asked, passwords, layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner) }
  })

/** What `running` comes to, with the waits between its retries passed at once. */
export const afterRetries = <A, E>(running: Fiber.Fiber<A, E>) =>
  TestClock.adjust('1 second').pipe(
    Effect.andThen(TestClock.withLive(Effect.sleep('20 millis'))),
    Effect.repeat({ until: () => running.pollUnsafe() !== undefined }),
    Effect.andThen(Fiber.join(running))
  )

export const repositoryConfig = (body: string) =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${body})\n`

/** Commits `files` to `branch` of `origin`, from `main`. */
export const committed = (origin: string, branch: string, files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-elsewhere-' })

    const git = (...args: string[]) =>
      runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

    yield* runCommand('git', ['clone', '--quiet', origin, elsewhere])

    if (branch !== 'main') yield* git('checkout', '--quiet', '-b', branch)

    for (const [name, content] of Object.entries(files)) yield* fs.writeFileString(`${elsewhere}/${name}`, content)

    yield* git('add', '--all')
    yield* git('commit', '--quiet', '-m', `${branch} config`)
    yield* git('push', '--quiet', 'origin', branch)
  })

/** The `Signed-off-by` lines of a commit's message. */
export const signOffs = (origin: string, revision: string) =>
  Effect.map(
    runCommand('git', ['-C', origin, 'log', '-1', '--format=%(trailers:key=Signed-off-by,valueonly)', revision]),
    lines => lines.split('\n').filter(Boolean)
  )

export const work = (origin: string, overrides: Partial<AgentStepWorkUnit> = {}): AgentStepWorkUnit => ({
  kind: 'agent_step',
  resourceClass: 'io',
  workspaceId: 'workspace-1',
  id: 'attempt-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'draft',
  attempt: 1,
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2999-01-01T00:00:00.000Z',
    lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
  },
  brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } },
  stepCredential: 'credential',
  checkout: 'write',
  repoBinding: {
    id: 'repo-1',
    provider: 'github',
    host: 'github.com',
    owner: 'kitman',
    name: 'demo',
    repositoryUrl: origin,
    defaultTargetBranch: 'main'
  },
  branch: 'kitman/run/run-1',
  ...overrides
})

export const submitted: WorkUnitHeartbeatResult = { settled: false, outputSubmitted: true }

export class LeaseFault extends Data.TaggedError('LeaseFault')<{ readonly message: string; readonly code: string }> {}

/** Kitman's answer to a Runner call it did not carry out. */
export class KitmanAnswer extends Data.TaggedError('KitmanAnswer')<{
  readonly message: string
  readonly code: string
  readonly status: number
}> {}

export const askCall = encodeJsonStringSync({
  type: 'assistant',
  message: {
    content: [{ type: 'tool_use', id: 'call-1', name: 'mcp__kitman__ask', input: { prompt: 'Which one?' } }]
  }
})

/** Checkpoints kept as Kitman keeps them, with the agent's SessionUpdates as a queue. */
export const kitman = Effect.gen(function* () {
  const updates = yield* Queue.unbounded<void>()
  const saved: StepCheckpointValue[] = []

  const checkpoints: StepCheckpoints = {
    resume: retried => Effect.succeed(retried.attempt > 1 ? saved.at(-1) : undefined),
    save: (_work, checkpoint) => Effect.sync(() => void saved.push(checkpoint)),
    sessionUpdated: () => Queue.take(updates)
  }

  const sessionUpdate = Effect.andThen(
    Queue.offer(updates, undefined),
    Effect.sync(() => saved.length)
  ).pipe(
    Effect.flatMap(before =>
      Effect.sync(() => saved.length).pipe(
        Effect.repeat({ until: count => count > before, schedule: Schedule.spaced('20 millis') })
      )
    )
  )

  return { checkpoints, saved, sessionUpdate }
})

/** Answers a git client's request for the bare repository at `path` under `root` through `git http-backend`. */
export const answerAsGit = (
  { root, path, query }: { readonly root: string; readonly path: string; readonly query: string },
  request: IncomingMessage,
  response: ServerResponse
) => {
  const backend = spawn('git', ['http-backend'], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: path,
      QUERY_STRING: query,
      REQUEST_METHOD: request.method ?? 'GET',
      CONTENT_TYPE: request.headers['content-type'] ?? '',
      HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? '',
      GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''),
      REMOTE_ADDR: '127.0.0.1'
    }
  })

  const chunks: Buffer[] = []

  request.pipe(backend.stdin)
  backend.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  backend.on('close', () => {
    const output = Buffer.concat(chunks)
    const split = output.indexOf('\r\n\r\n')
    const headers = output.subarray(0, split).toString().split('\r\n')
    let status = 200

    for (const header of headers) {
      const [key = '', ...value] = header.split(':')

      if (key.toLowerCase() === 'status') status = Number.parseInt(value.join(':').trim(), 10)
      else response.setHeader(key, value.join(':').trim())
    }

    response.writeHead(status).end(output.subarray(split + 4))
  })
}

/**
 * Serves a bare repository over smart HTTP through `git http-backend`, as a forge does, answering with a 502 as a
 * forge's proxy does in an outage: its first upload-pack request, or each request `down` picks by the ref
 * advertisements asked for so far.
 */
export const flakyHttpForge = (origin: string, down?: (advertisements: number) => boolean) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly url: string; readonly close: () => void; readonly failed: () => number }>(resume => {
      let failures = 0
      let advertisements = 0
      const root = origin.slice(0, origin.lastIndexOf('/'))
      const name = origin.slice(origin.lastIndexOf('/') + 1)

      const server = createServer((request, response) => {
        const [path = '', query = ''] = (request.url ?? '').split('?')

        if (path.endsWith('/info/refs')) advertisements += 1

        const failing =
          down === undefined
            ? request.method === 'POST' && path.endsWith('/git-upload-pack') && failures === 0
            : down(advertisements)

        if (failing) {
          failures += 1
          request.resume()
          response.writeHead(502, { 'content-type': 'text/html' }).end('<html>502 Bad Gateway</html>')

          return
        }

        answerAsGit({ root, path, query }, request, response)
      })

      // SAFETY: a server listening on a TCP port has an AddressInfo address.
      server.listen(0, '127.0.0.1', () =>
        resume(
          Effect.succeed({
            url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/${name}`,
            close: () => server.close(),
            failed: () => failures
          })
        )
      )
    }),
    ({ close }) => Effect.sync(close)
  )
