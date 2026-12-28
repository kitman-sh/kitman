import { toIso } from '@kitman/core/time'
import { type RunnerSignal, RunSettled, UpdateAvailable, WorkAvailable } from '@kitman/live/rpc/runner'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as BunServices from '@effect/platform-bun/BunServices'
import {
  type AgentEvent,
  type AgentStepWorkUnit,
  ForgeAccessPurpose,
  type ProjectPlatform,
  type RunFileRecord,
  type TranscriptAppendEntry,
  type WorkUnitHeartbeatResult
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { describe, expect, it } from '@effect/vitest'
import { Compression } from '@kitman/core/compression'
import { TestFailure } from '@kitman/core/test-failure'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Exit from 'effect/Exit'
import type { PlatformError } from 'effect/PlatformError'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Logger from 'effect/Logger'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Queue from 'effect/Queue'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
import * as TestClock from 'effect/testing/TestClock'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { DatabaseSync } from 'node:sqlite'
import {
  type AfterMergeRun,
  type AgentStepRun,
  agentStepExecutor as stepExecutorOf,
  clearSettledCheckpoints,
  gitRemote,
  gitTransfer,
  listenForSignals,
  pushWork,
  replaceBranch,
  repositoryClone,
  rpcStepCheckpoints,
  runCheckouts,
  type StepCheckpoints,
  type SessionFiles,
  type StepCheckpointValue,
  type StepSession
} from './agent-step-executor'
import { gitAlone, settleCheckout } from './checkout-git'
import { runCommand } from './command'
import { contendedReference } from './contended-reference.test-support'
import { AfterMergeUnrun } from './verification-executor'
import { repositoryUrl } from './repo-materializer'
import { makeReplicaSignals, type HarnessSpend } from './runner-replica'
import { openCodeRunning, realOpenCode2 } from './real-opencode.test-support'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- git http-backend is a CGI program a plain HTTP server runs
import { spawn } from 'node:child_process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { conversationSessionName, findSession, packConversation, packStampedSession } from './harness-sessions'
import { workspaceRetention } from './workspace-retention'

const services = Layer.merge(BunServices.layer, Compression.layer)

/** Each fake agent here starts its Harness first, unless a test runs the executor through `stepExecutorOf` itself. */
const agentStepExecutor = (input: Parameters<typeof stepExecutorOf>[0]) =>
  stepExecutorOf({
    ...input,
    runAgent: (unit, worktree, session, steered, refused, launched) =>
      Effect.andThen(launched, input.runAgent(unit, worktree, session, steered, refused, launched))
  })

/** A bare origin repository with one commit on `main`, standing in for the forge. */
const forge = Effect.gen(function* () {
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

const repositoryConfig = (body: string) =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${body})\n`

/** Commits `files` to `branch` of `origin`, from `main`. */
const committed = (origin: string, branch: string, files: Readonly<Record<string, string>>) =>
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
const signOffs = (origin: string, revision: string) =>
  Effect.map(
    runCommand('git', ['-C', origin, 'log', '-1', '--format=%(trailers:key=Signed-off-by,valueonly)', revision]),
    lines => lines.split('\n').filter(Boolean)
  )

/**
 * Serves a bare repository over smart HTTP through `git http-backend`, as a forge does, answering with a 502 as a
 * forge's proxy does in an outage: its first upload-pack request, or each request `down` picks by the ref
 * advertisements asked for so far.
 */
const flakyHttpForge = (origin: string, down?: (advertisements: number) => boolean) =>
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

const work = (origin: string, overrides: Partial<AgentStepWorkUnit> = {}): AgentStepWorkUnit => ({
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

const forgeCredential = { username: 'oauth2', password: 'secret-token' }

/** Serves `origin` as the forge `work` names, answering 401 to the first `refusals` transfers `refuses` picks. */
const forgeRefusing = (origin: string, refusals: number, refuses: (args: readonly string[]) => boolean) =>
  Effect.gen(function* () {
    const real = yield* ChildProcessSpawner.ChildProcessSpawner
    let asked = 0

    const spawner = ChildProcessSpawner.make(command => {
      if (!Predicate.isTagged(command, 'StandardCommand') || command.options.env?.['GIT_CONFIG_VALUE_0'] === undefined)
        return real.spawn(command)

      if (refuses(command.args.filter(Predicate.isString))) {
        asked += 1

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

    return { asked: () => asked, layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner) }
  })

const submitted: WorkUnitHeartbeatResult = { settled: false, outputSubmitted: true }

class LeaseFault extends Data.TaggedError('LeaseFault')<{ readonly message: string; readonly code: string }> {}

/** Kitman's answer to a Runner call it did not carry out. */
class KitmanAnswer extends Data.TaggedError('KitmanAnswer')<{
  readonly message: string
  readonly code: string
  readonly status: number
}> {}

const askCall = encodeJsonStringSync({
  type: 'assistant',
  message: {
    content: [{ type: 'tool_use', id: 'call-1', name: 'mcp__kitman__ask', input: { prompt: 'Which one?' } }]
  }
})

describe('agentStepExecutor', () => {
  it.effect('pushes a write Step to the Run branch, and a later Step on another Runner starts from it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const firstRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-a-' })
      const secondRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-b-' })
      const seen: string[] = []

      const first = yield* agentStepExecutor({
        rootDir: firstRoot,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n').pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin))

      expect(first).toMatchObject({ status: 'completed', revision: expect.stringMatching(/^[a-f0-9]{40}$/) })

      if (first.status !== 'completed' || first.revision === undefined) return yield* Effect.die('no revision')
      const pushed = yield* runCommand('git', ['-C', origin, 'rev-parse', 'refs/heads/kitman/run/run-1'])

      expect(pushed.trim()).toBe(first.revision)
      expect(yield* signOffs(origin, first.revision)).toEqual([])

      const second = yield* agentStepExecutor({
        rootDir: secondRoot,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: (_work, worktree) =>
          fs.readFileString(`${worktree}/PLAN.md`).pipe(
            Effect.tap(plan => Effect.sync(() => seen.push(plan))),
            Effect.as({ status: 'finished' as const })
          )
      })(work(origin, { id: 'attempt-2', stepKey: 'review', checkout: 'read', baseRevision: first.revision }))

      expect(second).toEqual({ status: 'settled' })
      expect(seen).toEqual(['the plan\n'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('asks for access by its Work Unit: to fetch for its checkout, to push for a checkpoint and its work', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, sessionUpdate } = yield* kitman
      const asked: string[] = []
      const step = work(origin)

      const attempt = (unit: AgentStepWorkUnit, rootDir: string) => {
        let done = false

        return agentStepExecutor({
          rootDir,
          checkpoints,
          heartbeat: () => Effect.sync(() => ({ settled: false, outputSubmitted: done })),
          forgeAccess: ({ id, lease }, purpose) =>
            Effect.sync(() => {
              asked.push(`${id} ${lease.leaseId} ${purpose}`)

              return undefined
            }),
          runAgent: (_work, worktree) =>
            Effect.gen(function* () {
              yield* fs.writeFileString(`${worktree}/WORK.md`, 'half done\n')

              if (unit.checkout === 'write') yield* sessionUpdate
              done = true

              return { status: 'finished' as const }
            })
        })(unit)
      }

      yield* attempt(step, yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }))
      expect([...new Set(asked)]).toEqual(['attempt-1 lease-1 fetch', 'attempt-1 lease-1 push'])
      // The checkpoint's push and the work's.
      expect(asked.filter(entry => entry.endsWith('push')).length).toBeGreaterThanOrEqual(2)

      asked.length = 0
      yield* attempt(
        { ...step, id: 'attempt-2', checkout: 'read' },
        yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      )
      expect([...new Set(asked)]).toEqual(['attempt-2 lease-1 fetch'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect("never pushes with its own git auth what Kitman refused, and does when Kitman can't be reached", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const pushedAfter = (failure: Error) =>
        Effect.gen(function* () {
          const origin = yield* forge

          const outcome = yield* agentStepExecutor({
            rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
            heartbeat: () => Effect.succeed(submitted),
            forgeAccess: (_work, purpose) => (purpose === 'push' ? Effect.fail(failure) : Effect.undefined),
            runAgent: (_work, worktree) =>
              fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n').pipe(Effect.as({ status: 'finished' as const }))
          })(work(origin)).pipe(Effect.exit)

          const branches = yield* runCommand('git', ['-C', origin, 'branch', '--list', 'kitman/run/run-1'])

          return { succeeded: Exit.isSuccess(outcome), pushed: branches.trim() !== '' }
        })

      const refused = { succeeded: false, pushed: false }

      for (const [code, status] of [
        ['stale_lease', 409],
        ['capability_denied', 403],
        ['conflict', 409],
        ['not_found', 404],
        ['forbidden', 403],
        ['runner_identity_revoked', 401],
        ['bad_request', 400]
      ] as const)
        expect({ code, ...(yield* pushedAfter(new KitmanAnswer({ message: 'Refused', code, status }))) }).toEqual({
          code,
          ...refused
        })

      for (const unreached of [
        new TestFailure({ message: 'The API is restarting' }),
        new KitmanAnswer({ message: 'GitHub is down', code: 'forge_unavailable', status: 503 })
      ])
        expect(yield* pushedAfter(unreached)).toEqual({ succeeded: true, pushed: true })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('takes back a checkpoint whose lease was lost before Kitman recorded it, asking for no more access', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints } = yield* kitman
      const lost = new LeaseFault({ message: 'Not held', code: 'stale_lease' })
      const updates = yield* Queue.unbounded<void>()
      let held = true
      let saves = 0

      yield* agentStepExecutor({
        rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
        checkpoints: {
          ...checkpoints,
          sessionUpdated: () => Queue.take(updates),
          save: () =>
            Effect.suspend(() => {
              held = false
              saves += 1

              return Effect.fail(lost)
            })
        },
        heartbeat: () => Effect.succeed({ settled: false }),
        forgeAccess: () => Effect.suspend(() => (held ? Effect.undefined : Effect.fail(lost))),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'half done\n')
            yield* Queue.offer(updates, undefined)
            yield* Effect.sync(() => saves).pipe(
              Effect.repeat({ until: count => count > 0, schedule: Schedule.spaced('20 millis') })
            )

            return { status: 'finished' as const }
          })
      })(work(origin)).pipe(Effect.exit)

      expect(saves).toBeGreaterThan(0)
      expect(yield* runCommand('git', ['-C', origin, 'for-each-ref', 'refs/kitman'])).toBe('')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    "signs off a Step's commit when the base branch's file asks for it, not when only the Run's branch does",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        const signedOff = (branch: string) =>
          Effect.gen(function* () {
            const origin = yield* forge
            const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

            yield* committed(origin, branch, { 'kitman.config.ts': repositoryConfig('{ signOff: true }') })

            const outcome = yield* agentStepExecutor({
              rootDir,
              heartbeat: () => Effect.succeed(submitted),
              runAgent: (_work, worktree) =>
                fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n').pipe(Effect.as({ status: 'finished' as const }))
            })(work(origin, { baseRevision: `origin/${branch}`, baseline: 'origin/main' }))

            if (outcome.status !== 'completed' || outcome.revision === undefined)
              return yield* Effect.die('no revision')

            return yield* signOffs(origin, outcome.revision)
          })

        expect(yield* signedOff('main')).toEqual(['Kitman <runner@kitman.invalid>'])
        expect(yield* signedOff('feature')).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('leaves out the empty files srt leaves at the worktree root for its masks', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-srt-' })

      const result = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.all([
            fs.writeFileString(`${worktree}/.bashrc`, ''),
            fs.writeFileString(`${worktree}/.idea`, ''),
            fs.writeFileString(`${worktree}/.mcp.json`, '{"servers":{}}\n'),
            fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n')
          ]).pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin))

      if (result.status !== 'completed' || result.revision === undefined) return yield* Effect.die('no revision')
      const files = yield* runCommand('git', ['-C', origin, 'ls-tree', '--name-only', result.revision])

      expect(files.trim().split('\n').sort()).toEqual(['.mcp.json', 'PLAN.md', 'README.md'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect("merges someone's commits pushed meanwhile into a branch the Run took over, never force-pushing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const git = (...args: string[]) => Effect.map(runCommand('git', ['-C', origin, ...args]), out => out.trim())

      yield* git('update-ref', 'refs/heads/fix/theirs', 'refs/heads/main')

      const taken = (id: string) =>
        work(origin, {
          id,
          branch: 'fix/theirs',
          baseRevision: 'origin/fix/theirs',
          runBaseRevision: 'origin/fix/theirs'
        })

      const fastForward = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          fs.writeFileString(`${worktree}/FIX.md`, 'fixed\n').pipe(Effect.as({ status: 'finished' as const }))
      })(taken('attempt-1'))

      expect(fastForward).toMatchObject({ status: 'completed' })

      /** Someone's commit on the branch, writing `file` as `text`. */
      const theirCommit = (file: string, text: string) =>
        Effect.gen(function* () {
          const blob = yield* Effect.map(
            runCommand('sh', ['-c', `printf '%s' '${text}' | git -C '${origin}' hash-object -w --stdin`]),
            out => out.trim()
          )

          const index = { GIT_INDEX_FILE: `${rootDir}/their-index` }
          const indexed = (...args: string[]) => runCommand('git', ['-C', origin, ...args], { env: index })

          yield* indexed('read-tree', 'refs/heads/fix/theirs')
          yield* indexed('update-index', '--add', '--cacheinfo', `100644,${blob},${file}`)

          const tree = (yield* indexed('write-tree')).trim()

          return yield* git(
            '-c',
            'user.name=Someone',
            '-c',
            'user.email=someone@example.com',
            'commit-tree',
            '-p',
            'refs/heads/fix/theirs',
            '-m',
            'Their commit',
            tree
          )
        })

      const theirs = yield* theirCommit('THEIRS.md', 'theirs\n')

      const raced = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.andThen(
            git('update-ref', 'refs/heads/fix/theirs', theirs).pipe(Effect.provide(services)),
            fs.writeFileString(`${worktree}/MORE.md`, 'more\n').pipe(Effect.as({ status: 'finished' as const }))
          )
      })(taken('attempt-2'))

      expect(raced).toMatchObject({ status: 'completed' })
      expect(
        Exit.isSuccess(yield* Effect.exit(git('merge-base', '--is-ancestor', theirs, 'refs/heads/fix/theirs')))
      ).toBe(true)
      expect(yield* git('show', 'refs/heads/fix/theirs:MORE.md')).toBe('more')

      const conflicting = yield* theirCommit('FIX.md', 'their fix\n')

      const conflicted = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.andThen(
            git('update-ref', 'refs/heads/fix/theirs', conflicting).pipe(Effect.provide(services)),
            fs.writeFileString(`${worktree}/FIX.md`, 'our fix\n').pipe(Effect.as({ status: 'finished' as const }))
          )
      })(taken('attempt-3')).pipe(Effect.exit)

      expect(Exit.isSuccess(conflicted) ? conflicted.value : conflicted).toMatchObject({
        status: 'failed',
        failureClass: 'BranchConflict'
      })
      expect(yield* git('rev-parse', 'refs/heads/fix/theirs')).toBe(conflicting)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect(
    'fails a Step whose work conflicts with the branch it took over, naming the conflicting files and the two commits',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const git = (...args: string[]) => Effect.map(runCommand('git', ['-C', origin, ...args]), out => out.trim())

        yield* git('update-ref', 'refs/heads/fix/theirs', 'refs/heads/main')

        const blob = yield* Effect.map(
          runCommand('sh', ['-c', `printf 'theirs\\n' | git -C '${origin}' hash-object -w --stdin`]),
          out => out.trim()
        )

        const index = { GIT_INDEX_FILE: `${rootDir}/their-index` }
        const indexed = (...args: string[]) => runCommand('git', ['-C', origin, ...args], { env: index })

        yield* indexed('read-tree', 'refs/heads/fix/theirs')
        yield* indexed('update-index', '--add', '--cacheinfo', `100644,${blob},ADDED.md`)

        const theirHead = yield* git(
          '-c',
          'user.name=Someone',
          '-c',
          'user.email=someone@example.com',
          'commit-tree',
          '-p',
          'refs/heads/fix/theirs',
          '-m',
          'Their commit',
          (yield* indexed('write-tree')).trim()
        )

        const outcome = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            Effect.andThen(
              git('update-ref', 'refs/heads/fix/theirs', theirHead).pipe(Effect.provide(services)),
              fs.writeFileString(`${worktree}/ADDED.md`, 'ours\n').pipe(Effect.as({ status: 'finished' as const }))
            )
        })(
          work(origin, {
            branch: 'fix/theirs',
            baseRevision: 'origin/fix/theirs',
            runBaseRevision: 'origin/fix/theirs'
          })
        )

        expect(outcome).toMatchObject({ status: 'failed', failureClass: 'BranchConflict' })

        const summary = outcome.status === 'failed' ? (outcome.failureSummary ?? '') : ''

        expect(summary).toContain('ADDED.md')
        expect(summary).toContain(theirHead.slice(0, 7))

        const clone = repositoryClone(rootDir, 'repo-1')

        const ourCommits = yield* Effect.filter(
          [...new Set(summary.match(/\b[0-9a-f]{7,40}\b/gu) ?? [])].filter(sha => !theirHead.startsWith(sha)),
          sha =>
            Effect.map(
              Effect.exit(runCommand('git', ['-C', clone, 'show', `${sha}:ADDED.md`])),
              shown => Exit.isSuccess(shown) && shown.value === 'ours\n'
            )
        )

        expect(ourCommits).not.toEqual([])
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect(
    "starts a write Step on a branch the Run took over from the branch's head, when it holds the Step's base",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pusher-' })
        const git = (...args: string[]) => Effect.map(runCommand('git', ['-C', seed, ...args]), out => out.trim())
        const base = yield* Effect.map(runCommand('git', ['-C', origin, 'rev-parse', 'main']), out => out.trim())

        yield* runCommand('git', ['clone', '--quiet', origin, seed])
        yield* git('checkout', '-b', 'fix/theirs')
        yield* fs.writeFileString(`${seed}/ADDED.md`, 'theirs\n')
        yield* git('add', 'ADDED.md')
        yield* git('-c', 'user.name=Someone', '-c', 'user.email=someone@example.com', 'commit', '-m', 'Their commit')
        yield* git('push', '--quiet', 'origin', 'fix/theirs')

        const theirHead = yield* git('rev-parse', 'HEAD')
        let seen = ''

        const outcome = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            Effect.map(fs.readFileString(`${worktree}/ADDED.md`), text => {
              seen = text

              return { status: 'finished' as const }
            })
        })(work(origin, { branch: 'fix/theirs', baseRevision: base, runBaseRevision: 'origin/fix/theirs' }))

        expect(seen).toBe('theirs\n')
        expect(outcome.status).toBe('completed')
        expect(yield* Effect.map(runCommand('git', ['-C', origin, 'rev-parse', 'fix/theirs']), out => out.trim())).toBe(
          theirHead
        )
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect.each([
    { moved: true, starts: 'from the branch head, not a checkpoint started before it' },
    { moved: false, starts: 'from its checkpoint when the branch has not moved' }
  ])('restarts a write Step on a branch the Run took over $starts', ({ moved }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-home-' })
      const git = (...args: string[]) => Effect.map(runCommand('git', ['-C', origin, ...args]), out => out.trim())
      const index = { GIT_INDEX_FILE: `${rootDir}/index` }
      const indexed = (...args: string[]) => runCommand('git', ['-C', origin, ...args], { env: index })
      const author = ['-c', 'user.name=Someone', '-c', 'user.email=someone@example.com']

      const commitWith = (parent: string, file: string, message: string) =>
        Effect.gen(function* () {
          const blob = yield* Effect.map(
            runCommand('sh', ['-c', `printf '${file}\\n' | git -C '${origin}' hash-object -w --stdin`]),
            out => out.trim()
          )

          yield* indexed('read-tree', parent)
          yield* indexed('update-index', '--add', '--cacheinfo', `100644,${blob},${file}`)

          return yield* git(
            ...author,
            'commit-tree',
            '-p',
            parent,
            '-m',
            message,
            (yield* indexed('write-tree')).trim()
          )
        })

      const base = yield* git('rev-parse', 'main')
      const ref = 'refs/kitman/checkpoints/run-1/attempt-0'

      yield* git('update-ref', ref, yield* commitWith(base, 'CHECKPOINT.md', 'Kitman checkpoint'))
      yield* git(
        'update-ref',
        'refs/heads/fix/theirs',
        moved ? yield* commitWith(base, 'ADDED.md', 'Their commit') : base
      )

      const revision = yield* git('rev-parse', ref)

      const session = {
        harness: 'claude',
        id: 'session-1',
        name: 'session-1.jsonl',
        content: yield* (yield* Compression).gzip.compress(new TextEncoder().encode('{"turn":1}\n'))
      }

      let files: string[] = []
      let resumed: StepSession | undefined

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed(submitted),
        checkpoints: {
          resume: () => Effect.succeed({ ref, revision, session }),
          save: () => Effect.void,
          sessionUpdated: () => Effect.never
        },
        runAgent: (_work, worktree, started) =>
          Effect.map(fs.readDirectory(worktree), entries => {
            files = entries
            resumed = started

            return { status: 'finished' as const }
          })
      })(
        work(origin, {
          branch: 'fix/theirs',
          baseRevision: base,
          runBaseRevision: 'origin/fix/theirs',
          brief: { ...work(origin).brief, harness: 'claude' }
        })
      )

      expect(outcome.status).toBe('completed')
      expect(files.includes('CHECKPOINT.md')).toBe(!moved)
      expect(files.includes('ADDED.md')).toBe(moved)
      // The agent is told its work is restored only when it is.
      expect(resumed?.workspaceRestored).toBe(!moved)
      expect(resumed?.transcript !== undefined).toBe(!moved)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('pushes a finished Step again when its push fails, rather than lose its work', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      let pushAttempts = 0

      const failFirstPush = ChildProcessSpawner.make(command => {
        if (
          Predicate.isTagged(command, 'StandardCommand') &&
          command.command === 'git' &&
          command.args.includes('push') &&
          pushAttempts === 0
        ) {
          pushAttempts += 1

          return real.spawn(ChildProcess.make('sh', ['-c', 'echo "transient push error" >&2; exit 1']))
        }

        if (
          Predicate.isTagged(command, 'StandardCommand') &&
          command.command === 'git' &&
          command.args.includes('push')
        )
          pushAttempts += 1

        return real.spawn(command)
      })

      const result = yield* agentStepExecutor({
        rootDir: root,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n').pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin)).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failFirstPush))

      expect(result).toMatchObject({ status: 'completed' })
      expect(pushAttempts).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('starts a later Step from a commit its replica already holds when the forge cannot be reached', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const seen: string[] = []

      const first = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n').pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin))

      if (first.status !== 'completed' || first.revision === undefined) return yield* Effect.die('no revision')

      // The forge is gone: only a fetch would notice.
      yield* fs.rename(origin, `${origin}-away`)

      const second = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: (_work, worktree) =>
          fs.readFileString(`${worktree}/PLAN.md`).pipe(
            Effect.tap(plan => Effect.sync(() => seen.push(plan))),
            Effect.as({ status: 'finished' as const })
          )
      })(work(origin, { id: 'attempt-2', stepKey: 'review', checkout: 'read', baseRevision: first.revision })).pipe(
        Effect.ensuring(Effect.ignore(fs.rename(`${origin}-away`, origin)))
      )

      expect(second).toEqual({ status: 'settled' })
      expect(seen).toEqual(['the plan\n'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('fetches origin before a Step whose base it holds, so the branch it merges in is the forge head', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const seen: string[] = []
      const git = (...args: string[]) => Effect.map(runCommand('git', ['-C', origin, ...args]), out => out.trim())

      const first = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n').pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin))

      if (first.status !== 'completed' || first.revision === undefined) return yield* Effect.die('no revision')

      // main moves on at the forge after the first Step.
      const tree = yield* git('rev-parse', 'main^{tree}')

      const next = yield* git(
        '-c',
        'user.name=Kitman',
        '-c',
        'user.email=kitman@example.test',
        'commit-tree',
        tree,
        '-p',
        'main',
        '-m',
        'next'
      )

      yield* git('update-ref', 'refs/heads/main', next)

      yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: (_work, worktree) =>
          runCommand('git', ['-C', worktree, 'rev-parse', 'origin/main']).pipe(
            Effect.tap(head => Effect.sync(() => seen.push(head.trim()))),
            Effect.as({ status: 'finished' as const }),
            Effect.provide(services),
            Effect.orDie
          )
      })(work(origin, { id: 'attempt-2', stepKey: 'sync:1', checkout: 'read', baseRevision: first.revision }))

      expect(seen).toEqual([next])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('clones again after the forge answers a 502, and the Step goes on', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const httpForge = yield* flakyHttpForge(origin)
      const { repoBinding } = work(origin)
      const seen: string[] = []

      if (repoBinding === undefined) return yield* new TestFailure({ message: 'The Step has no repository' })

      const result = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: (_work, worktree) =>
          fs.readFileString(`${worktree}/README.md`).pipe(
            Effect.tap(readme => Effect.sync(() => seen.push(readme))),
            Effect.as({ status: 'finished' as const })
          )
      })(
        work(origin, {
          stepKey: 'review',
          checkout: 'read',
          repoBinding: { ...repoBinding, repositoryUrl: httpForge.url }
        })
      )

      expect(httpForge.failed()).toBe(1)
      expect(result).toEqual({ status: 'settled' })
      expect(seen).toEqual(['hello\n'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('goes on with a Step whose fetch lost a race for a branch reference to another git process', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const scripts = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-race-' })

      const execute = agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: () => Effect.succeed({ status: 'finished' as const })
      })

      yield* committed(origin, 'feature/other', { 'OTHER.md': 'one\n' })
      expect(yield* execute(work(origin))).toMatchObject({ status: 'completed' })

      const clone = repositoryClone(rootDir, 'repo-1')
      const tracking = 'refs/remotes/origin/feature/other'
      const before = yield* runCommand('git', ['-C', clone, 'rev-parse', tracking])

      yield* committed(origin, 'feature/other-next', { 'OTHER.md': 'two\n' })
      yield* runCommand('git', ['-C', origin, 'branch', '--force', 'feature/other', 'feature/other-next'])

      // Origin packs objects only once the fetch has read the clone's references, and before it writes them.
      yield* fs.writeFileString(
        `${scripts}/pack-objects`,
        `#!/bin/sh
if mkdir '${scripts}/raced' 2>/dev/null; then
  env -u GIT_DIR git -C '${clone}' fetch --quiet '${origin}' '+refs/heads/feature/other:${tracking}' >&2 || exit 1
fi
exec "$@"
`
      )
      yield* fs.writeFileString(
        `${scripts}/upload-pack`,
        `#!/bin/sh
echo fetch >> '${scripts}/fetches'
exec git -c uploadpack.packObjectsHook='${scripts}/pack-objects' upload-pack "$@"
`
      )
      yield* fs.chmod(`${scripts}/pack-objects`, 0o755)
      yield* fs.chmod(`${scripts}/upload-pack`, 0o755)
      yield* runCommand('git', ['-C', clone, 'config', 'remote.origin.uploadpack', `${scripts}/upload-pack`])

      const outcome = yield* execute(work(origin, { id: 'attempt-2', stepKey: 'review', checkout: 'read' }))

      expect(yield* fs.exists(`${scripts}/raced`)).toBe(true)
      expect(yield* runCommand('git', ['-C', clone, 'rev-parse', tracking])).not.toBe(before)
      expect(outcome).toMatchObject({ status: 'completed' })
      expect((yield* fs.readFileString(`${scripts}/fetches`)).trim().split('\n').length).toBeGreaterThan(1)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  /** A replica that has cloned `origin`, whose `feature/other` has moved since. */
  const behindOther = (origin: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      let agents = 0

      const execute = agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: () =>
          Effect.sync(() => {
            agents += 1

            return { status: 'finished' as const }
          })
      })

      yield* committed(origin, 'feature/other', { 'OTHER.md': 'one\n' })
      expect(yield* execute(work(origin))).toMatchObject({ status: 'completed' })

      yield* committed(origin, 'feature/other-next', { 'OTHER.md': 'two\n' })
      yield* runCommand('git', ['-C', origin, 'branch', '--force', 'feature/other', 'feature/other-next'])

      return { execute, clone: repositoryClone(rootDir, 'repo-1'), agents: () => agents }
    })

  const readsMain = { id: 'attempt-2', stepKey: 'review', checkout: 'read', baseRevision: 'origin/main' } as const

  it.live('tries a fetch again that lost a race among more branches than the end of its output names', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const { execute, clone } = yield* behindOther(origin)

      for (let branch = 10; branch < 40; branch += 1)
        yield* runCommand('git', ['-C', origin, 'branch', `feature/with-a-long-name-${branch}`, 'main'])

      const contended = yield* contendedReference(clone, 'refs/remotes/origin/feature/other', 1)

      expect(yield* execute(work(origin, readsMain))).toMatchObject({ status: 'completed' })
      expect(yield* contended.reads).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    "starts the Step again, saying what git said, when a fetch can't lock a branch reference after its tries",
    () =>
      Effect.gen(function* () {
        const origin = yield* forge
        const { execute, clone, agents } = yield* behindOther(origin)
        const contended = yield* contendedReference(clone, 'refs/remotes/origin/feature/other', Infinity)
        const outcome = yield* execute(work(origin, readsMain))

        expect(outcome).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining("feature/other.lock': File exists"),
          restart: { reason: 'forge_unreachable' },
          harnessStarted: false
        })
        expect(yield* contended.reads).toBe(5)
        expect(agents()).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(services)),
    90_000
  )

  it.live('fails at once when a fetch fails on a broken reference, which no other git process changes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { execute, clone } = yield* behindOther(origin)
      const contended = yield* contendedReference(clone, 'refs/remotes/origin/feature/other', 0)

      yield* fs.writeFileString(`${clone}/.git/refs/remotes/origin/feature/other`, 'broken\n')

      const failed = yield* Effect.flip(execute(work(origin, readsMain)))

      expect(failed).toMatchObject({ name: 'CommandFailed', message: expect.stringContaining('bad object') })
      expect(yield* contended.reads).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('reads a tag again whose fetch found it locked by another git process', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const checkouts = runCheckouts(rootDir)
      const { repoBinding } = work(origin)

      if (repoBinding === undefined) return yield* new TestFailure({ message: 'The Step has no repository' })

      yield* checkouts.clone(repoBinding)
      yield* runCommand('git', ['-C', origin, 'tag', 'v1.0.0', 'main'])

      const main = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'main'])).trim()
      const contended = yield* contendedReference(repositoryClone(rootDir, 'repo-1'), 'refs/tags/v1.0.0', 2)

      expect(yield* checkouts.tagCommit(repoBinding, 'v1.0.0')).toBe(main)
      // One listing and two fetches.
      expect(yield* contended.reads).toBe(3)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each([
    ['delivers', 1, { status: 'completed' }],
    ['starts again', Infinity, { status: 'failed', restart: { reason: 'forge_unreachable' } }]
  ] as const)(
    '%s a finished Step whose fetch of commits pushed meanwhile found the branch reference locked %d times',
    ([, held, expected]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const scope = yield* Effect.scope

        yield* committed(origin, 'fix/theirs', { 'FIX.md': 'one\n' })
        yield* committed(origin, 'fix/next', { 'FIX.md': 'one\n', 'THEIRS.md': 'theirs\n' })

        const outcome = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            Effect.gen(function* () {
              yield* fs.writeFileString(`${worktree}/MORE.md`, 'more\n')
              yield* runCommand('git', ['-C', origin, 'branch', '--force', 'fix/theirs', 'fix/next'])
              yield* contendedReference(repositoryClone(rootDir, 'repo-1'), 'refs/remotes/origin/fix/theirs', held)

              return { status: 'finished' as const }
            }).pipe(Effect.provideService(Scope.Scope, scope), Effect.provide(services))
        })(
          work(origin, {
            branch: 'fix/theirs',
            baseRevision: 'origin/fix/theirs',
            runBaseRevision: 'origin/fix/theirs'
          })
        )

        expect(outcome).toMatchObject(expected)
        expect(outcome).not.toHaveProperty('harnessStarted')
      }).pipe(Effect.scoped, Effect.provide(services)),
    90_000
  )

  describe('a merge Step', () => {
    /** A Run branch that changed README.md, and a `main` at the forge that has changed it since, as `target`. */
    const movedOn = (target: string, files: Readonly<Record<string, string>> = {}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-elsewhere-' })

        const built = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            fs.writeFileString(`${worktree}/README.md`, 'build\n').pipe(Effect.as({ status: 'finished' as const }))
        })(work(origin))

        if (built.status !== 'completed' || built.revision === undefined) return yield* Effect.die('no revision')

        const git = (...args: string[]) =>
          runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

        yield* runCommand('git', ['clone', '--quiet', origin, elsewhere])
        yield* fs.writeFileString(`${elsewhere}/README.md`, target)
        yield* fs.writeFileString(`${elsewhere}/TARGET.md`, 'only on main\n')

        for (const [name, content] of Object.entries(files)) yield* fs.writeFileString(`${elsewhere}/${name}`, content)

        yield* git('add', '--all')
        yield* git('commit', '--quiet', '-m', 'main moves on')
        yield* git('push', '--quiet', 'origin', 'main')

        return { origin, rootDir, branchHead: built.revision, main: (yield* git('rev-parse', 'HEAD')).trim() }
      })

    const answeredMerged: WorkUnitHeartbeatResult = { ...submitted, outputMerged: true }

    const mergeStep = (origin: string, branchHead: string) =>
      work(origin, { id: 'attempt-2', stepKey: 'sync:1', baseRevision: branchHead, mergeTarget: 'main' })

    const parents = (origin: string, revision: string) =>
      Effect.map(runCommand('git', ['-C', origin, 'rev-list', '--parents', '-n', '1', revision]), out =>
        out.trim().split(' ').slice(1)
      )

    it.effect('merges the target outside the agent, which settles the conflict in its files, and commits it', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead, main } = yield* movedOn('target\n')
        const notes: (readonly string[] | undefined)[] = []

        const merged = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(answeredMerged),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              notes.push(session.notes)
              expect(yield* fs.readFileString(`${worktree}/README.md`)).toContain('<<<<<<< ')
              yield* fs.writeFileString(`${worktree}/README.md`, 'build and target\n')

              return { status: 'finished' as const }
            })
        })(mergeStep(origin, branchHead))

        if (merged.status !== 'completed' || merged.revision === undefined) return yield* Effect.die('not merged')

        expect(notes).toEqual([
          [
            [
              "Kitman's merge of `origin/main`: it conflicts, and the merge stays open until you answer.",
              '- README.md: it holds conflict markers.',
              'Answer merged and Kitman commits these files as you leave them, a file you deleted as deleted; answer conflict and Kitman aborts the merge.',
              "Change outside the conflicts only what settling them needs, such as an import, and reformat nothing: Kitman aborts a merge that reformats a line git merged. Format only with the repository's own formatter."
            ].join('\n')
          ]
        ])
        expect(yield* parents(origin, 'refs/heads/kitman/run/run-1')).toEqual([branchHead, main])
        expect(yield* runCommand('git', ['-C', origin, 'show', `${merged.revision}:README.md`])).toBe(
          'build and target\n'
        )
        expect(yield* runCommand('git', ['-C', origin, 'show', `${merged.revision}:TARGET.md`])).toBe('only on main\n')
        // The settled conflict changed the branch's own diff, so only a review of README.md can approve the merge.
        expect(merged.catchUp).toEqual({
          from: branchHead,
          head: merged.revision,
          conflicted: ['README.md'],
          rewritten: [],
          changed: ['README.md'],
          truncated: false
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect("reports the target's commit it merged, which a review diffs the pushed branch against", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead, main } = yield* movedOn('target\n')

        const synced = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(answeredMerged),
          runAgent: (_work, worktree) =>
            fs
              .writeFileString(`${worktree}/README.md`, 'build and target\n')
              .pipe(Effect.as({ status: 'finished' as const }))
        })(mergeStep(origin, branchHead))

        if (synced.status !== 'completed' || synced.revision === undefined) return yield* Effect.die('not merged')

        expect(synced.syncedTarget).toBe(main)
        expect(synced.syncedTarget).not.toBe(synced.revision)
        expect(yield* runCommand('git', ['-C', origin, 'diff', '--name-only', `${main}...${synced.revision}`])).toBe(
          'README.md\n'
        )
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('reports what the agent changed besides the conflict while the merge was open as rewritten', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead } = yield* movedOn('target\n')

        const merged = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(answeredMerged),
          runAgent: (_work, worktree) =>
            Effect.gen(function* () {
              yield* fs.writeFileString(`${worktree}/README.md`, 'build and target\n')
              yield* fs.writeFileString(`${worktree}/MIGRATION.sql`, 'regenerated\n')
              yield* fs.writeFileString(`${worktree}/TARGET.md`, 'only on main, fixed for the merge\n')

              return { status: 'finished' as const }
            })
        })(mergeStep(origin, branchHead))

        if (merged.status !== 'completed' || merged.revision === undefined) return yield* Effect.die('not merged')

        expect(merged.catchUp).toEqual({
          from: branchHead,
          head: merged.revision,
          conflicted: ['README.md'],
          rewritten: ['MIGRATION.sql', 'TARGET.md'],
          changed: ['MIGRATION.sql', 'README.md', 'TARGET.md'],
          truncated: false
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    const branchAt = (origin: string) =>
      Effect.map(runCommand('git', ['-C', origin, 'rev-parse', 'refs/heads/kitman/run/run-1']), out => out.trim())

    /** A Run's branch and `main` change one line of an oxfmt file each, and the agent settles the catch-up's conflict. */
    const oxfmtCatchUp = (
      resolve: (merged: string) => string,
      rewrites: Readonly<Record<string, string>> = {},
      onMain: { readonly target?: readonly string[]; readonly attributes?: string; readonly file?: string } = {}
    ) =>
      Effect.gen(function* () {
        const appFile = onMain.file ?? 'src/app.ts'
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-elsewhere-' })

        const git = (...args: string[]) =>
          runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

        const pushToMain = (files: Readonly<Record<string, string>>, message: string) =>
          Effect.gen(function* () {
            for (const [name, content] of Object.entries(files))
              yield* fs.writeFileString(`${elsewhere}/${name}`, content)

            yield* git('add', '--all')
            yield* git('commit', '--quiet', '-m', message)
            yield* git('push', '--quiet', 'origin', 'main')
          })

        yield* runCommand('git', ['clone', '--quiet', origin, elsewhere])
        yield* fs.makeDirectory(`${elsewhere}/src`)
        yield* pushToMain(
          {
            '.oxfmtrc.json': encodeJsonStringSync({
              printWidth: 120,
              singleQuote: true,
              semi: false,
              trailingComma: 'none'
            }),
            [appFile]: oxfmtLines('base').join('\n'),
            'src/greet.ts': greetLines.join('\n'),
            'src/attempt.ts': attemptLines.join('\n'),
            ...(onMain.attributes === undefined ? undefined : { '.gitattributes': onMain.attributes })
          },
          'oxfmt app'
        )

        const built = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            fs
              .writeFileString(`${worktree}/${appFile}`, oxfmtLines('build').join('\n'))
              .pipe(Effect.as({ status: 'finished' as const }))
        })(work(origin))

        if (built.status !== 'completed' || built.revision === undefined) return yield* Effect.die('no revision')

        yield* pushToMain({ [appFile]: (onMain.target ?? oxfmtLines('target')).join('\n') }, 'main moves on')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(answeredMerged),
          runAgent: (_work, worktree) =>
            Effect.gen(function* () {
              const merged = yield* fs.readFileString(`${worktree}/${appFile}`)

              expect(merged.includes('<<<<<<< ')).toBe(onMain.attributes === undefined)
              yield* fs.writeFileString(`${worktree}/${appFile}`, resolve(merged))

              for (const [name, content] of Object.entries(rewrites))
                yield* fs.writeFileString(`${worktree}/${name}`, content)

              return { status: 'finished' as const }
            })
        })(mergeStep(origin, built.revision))

        const pushed = yield* runCommand('git', ['-C', origin, 'show', `${yield* branchAt(origin)}:${appFile}`])

        return { result, pushed, origin }
      })

    const oxfmtLines = (version: string) => [
      "export const greet = (name: string) => 'Hello, ' + name",
      '',
      "export const settings = { retries: 3, timeoutMs: 5_000, backoff: 'exponential', label: 'catch-up merge example' }",
      '',
      `export const version = '${version}'`,
      ''
    ]

    const greetLines = ["export const greet = (name: string) => 'Hello, ' + name", '']

    const attemptLines = [
      'export const attempt = Effect.gen(function* () {',
      '  const ready = yield* prepare()',
      '',
      '  return ready',
      '})',
      ''
    ]

    const settleVersion = (marked: string) =>
      marked.replace(/<<<<<<< [^\n]*\n[\s\S]*?>>>>>>> [^\n]*\n/, "export const version = 'build and target'\n")

    const outsideConflict = (lines: readonly string[]) => lines.filter(line => !line.includes('version'))

    it.effect(
      'fails a catch-up in an oxfmt repository whose conflict resolution reformats lines outside the conflict',
      () =>
        Effect.gen(function* () {
          // What the agent of KIT-936 did: it settled the one conflicting line and ran a default Prettier over the file.
          const prettierFormatted = [
            'export const greet = (name: string) => "Hello, " + name;',
            '',
            'export const settings = {',
            '  retries: 3,',
            '  timeoutMs: 5_000,',
            '  backoff: "exponential",',
            '  label: "catch-up merge example",',
            '};',
            '',
            'export const version = "build and target";',
            ''
          ].join('\n')

          const { result, pushed } = yield* oxfmtCatchUp(() => prettierFormatted)

          expect(result).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('src/app.ts') })
          expect(outsideConflict(pushed.split('\n'))).toEqual(outsideConflict(oxfmtLines('base')))
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fails a catch-up that reformats a conflicted file whose name holds a tab', () =>
      Effect.gen(function* () {
        const { result } = yield* oxfmtCatchUp(
          marked => settleVersion(marked).replace("'Hello, ' + name", '"Hello, " + name;'),
          {},
          { file: 'src/app\tcopy.ts' }
        )

        expect(result).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('app\tcopy.ts') })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('keeps the oxfmt formatting of a file whose catch-up conflict is settled in its conflicting lines', () =>
      Effect.gen(function* () {
        const { result, pushed } = yield* oxfmtCatchUp(settleVersion)

        expect(result).toMatchObject({ status: 'completed' })
        expect(pushed).toBe(
          oxfmtLines('base')
            .map(line => (line.includes('version') ? "export const version = 'build and target'" : line))
            .join('\n')
        )
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fails a catch-up whose agent reformats a file git merged cleanly while settling a conflict', () =>
      Effect.gen(function* () {
        const { result } = yield* oxfmtCatchUp(settleVersion, {
          'src/greet.ts': ['export const greet = (name: string) => "Hello, " + name;', ''].join('\n')
        })

        expect(result).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('src/greet.ts') })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('commits code a resolution changes outside the conflict, and reports it as rewritten for review', () =>
      Effect.gen(function* () {
        const greeted = (marked: string) =>
          settleVersion(marked).replace(
            'export const greet = (name: string)',
            "export const greet = (name: string, title = '')"
          )

        const { result, pushed } = yield* oxfmtCatchUp(greeted, {
          'src/greet.ts': [
            "export const greet = (name: string) => 'Hello, ' + name",
            "export const wave = 'o/'",
            ''
          ].join('\n')
        })

        expect(result).toMatchObject({ status: 'completed', catchUp: { rewritten: ['src/greet.ts'] } })
        expect(pushed).toContain("export const greet = (name: string, title = '')")
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('commits lines git merged that oxfmt lays out again around an edit the resolution needs', () =>
      Effect.gen(function* () {
        // The edit nests the body in a new function, so oxfmt indents the lines git merged one level deeper.
        const nested = [
          "export const attempt = (how: 'offered' | 'required') =>",
          '  Effect.gen(function* () {',
          '    const ready = yield* prepare(how)',
          '',
          '    return ready',
          '  })',
          ''
        ].join('\n')

        const { result, origin } = yield* oxfmtCatchUp(settleVersion, { 'src/attempt.ts': nested })

        expect(result).toMatchObject({ status: 'completed', catchUp: { rewritten: ['src/attempt.ts'] } })
        expect(yield* runCommand('git', ['-C', origin, 'show', `${yield* branchAt(origin)}:src/attempt.ts`])).toBe(
          nested
        )
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect("commits a file git could not merge settled as the target's, though it is laid out otherwise", () =>
      Effect.gen(function* () {
        const target = oxfmtLines('target').map(line =>
          line.startsWith('export const greet') ? line.replaceAll("'", '"') : line
        )

        const { result, pushed } = yield* oxfmtCatchUp(
          () => target.join('\n'),
          {},
          {
            target,
            attributes: 'src/app.ts -merge\n'
          }
        )

        expect(result).toMatchObject({ status: 'completed' })
        expect(pushed).toBe(target.join('\n'))
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fails a catch-up whose agent reformats a file git could not merge', () =>
      Effect.gen(function* () {
        const { result } = yield* oxfmtCatchUp(
          merged => merged.replace("'Hello, ' + name", '"Hello, " + name;'),
          {},
          { attributes: 'src/app.ts -merge\n' }
        )

        expect(result).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('src/app.ts') })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('aborts the merge when the agent answers conflict, so the branch is as it was', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead } = yield* movedOn('target\n')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            fs
              .writeFileString(`${worktree}/README.md`, 'half settled\n')
              .pipe(Effect.as({ status: 'finished' as const }))
        })(mergeStep(origin, branchHead))

        expect(result).toMatchObject({ status: 'completed', revision: branchHead })
        expect(result).not.toHaveProperty('catchUp')
        expect(result).not.toHaveProperty('cleanSync')
        expect(yield* branchAt(origin)).toBe(branchHead)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['edits a file the merge brought in cleanly', 'TARGET.md'],
      ['makes a new file', 'NOTES.md']
    ])('aborts the merge when the agent %s and then answers conflict, pushing nothing', ([, file]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead } = yield* movedOn('target\n')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            fs.writeFileString(`${worktree}/${file}`, 'tried\n').pipe(Effect.as({ status: 'finished' as const }))
        })(mergeStep(origin, branchHead))

        expect(result).toMatchObject({ status: 'completed', revision: branchHead })
        expect(yield* branchAt(origin)).toBe(branchHead)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fails the attempt and aborts the merge when the agent answers merged but leaves a marker', () =>
      Effect.gen(function* () {
        const { origin, rootDir, branchHead } = yield* movedOn('target\n')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(answeredMerged),
          runAgent: () => Effect.succeed({ status: 'finished' as const })
        })(mergeStep(origin, branchHead))

        expect(result).toEqual({
          status: 'failed',
          failureSummary:
            'The agent answered merged but left conflict markers in README.md, so Kitman aborted the merge'
        })
        expect(yield* branchAt(origin)).toBe(branchHead)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    /** `movedOn`, with `main` deleting README.md and changing a binary file the Run's branch changed too. */
    const unmarkedConflicts = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-elsewhere-' })

      const git = (...args: string[]) =>
        runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

      yield* runCommand('git', ['clone', '--quiet', origin, elsewhere])
      yield* fs.writeFile(`${elsewhere}/logo.bin`, new Uint8Array([0, 1, 2]))
      yield* git('add', '--all')
      yield* git('commit', '--quiet', '-m', 'logo')
      yield* git('push', '--quiet', 'origin', 'main')

      const built = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.all([
            fs.writeFileString(`${worktree}/README.md`, 'build\n'),
            fs.writeFile(`${worktree}/logo.bin`, new Uint8Array([0, 1, 3]))
          ]).pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin, { baseRevision: (yield* git('rev-parse', 'HEAD')).trim() }))

      if (built.status !== 'completed' || built.revision === undefined) return yield* Effect.die('no revision')

      yield* git('rm', '--quiet', 'README.md')
      yield* fs.writeFile(`${elsewhere}/logo.bin`, new Uint8Array([0, 1, 4]))
      yield* git('add', '--all')
      yield* git('commit', '--quiet', '-m', 'main moves on')
      yield* git('push', '--quiet', 'origin', 'main')

      return { origin, rootDir, branchHead: built.revision, main: (yield* git('rev-parse', 'HEAD')).trim() }
    })

    it.effect(
      "names a deleted file's and a binary file's conflict, which have no markers, and aborts on conflict",
      () =>
        Effect.gen(function* () {
          const { origin, rootDir, branchHead } = yield* unmarkedConflicts
          const notes: (readonly string[] | undefined)[] = []

          const result = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: (_work, _worktree, session) =>
              Effect.sync(() => notes.push(session.notes)).pipe(Effect.as({ status: 'finished' as const }))
          })(mergeStep(origin, branchHead))

          expect(notes).toEqual([
            [
              [
                "Kitman's merge of `origin/main`: it conflicts, and the merge stays open until you answer.",
                "- README.md: the target deleted it and this branch changed it; this branch's version is in place.",
                "- logo.bin: git could not mark it, and this branch's version is in place.",
                'Answer merged and Kitman commits these files as you leave them, a file you deleted as deleted; answer conflict and Kitman aborts the merge.',
                "Change outside the conflicts only what settling them needs, such as an import, and reformat nothing: Kitman aborts a merge that reformats a line git merged. Format only with the repository's own formatter."
              ].join('\n')
            ]
          ])
          expect(result).toMatchObject({ status: 'completed', revision: branchHead })
          expect(yield* branchAt(origin)).toBe(branchHead)
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect("commits a deleted file's and a binary file's conflict as the agent settled them on merged", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead, main } = yield* unmarkedConflicts

        const merged = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(answeredMerged),
          runAgent: (_work, worktree) =>
            Effect.all([
              fs.remove(`${worktree}/README.md`),
              fs.writeFile(`${worktree}/logo.bin`, new Uint8Array([0, 1, 4]))
            ]).pipe(Effect.as({ status: 'finished' as const }))
        })(mergeStep(origin, branchHead))

        if (merged.status !== 'completed' || merged.revision === undefined) return yield* Effect.die('not merged')

        expect(yield* parents(origin, merged.revision)).toEqual([branchHead, main])
        expect(yield* runCommand('git', ['-C', origin, 'ls-tree', '--name-only', merged.revision])).not.toContain(
          'README.md'
        )
        expect(yield* runCommand('git', ['-C', origin, 'rev-parse', `${merged.revision}:logo.bin`])).toBe(
          yield* runCommand('git', ['-C', origin, 'rev-parse', `${main}:logo.bin`])
        )
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('answers a clean merge and one already up to date without starting the agent', () =>
      Effect.gen(function* () {
        const { origin, rootDir, branchHead, main } = yield* movedOn('hello\n')

        const runAgent: AgentStepRun = () => Effect.die('a clean sync started the agent')
        const heartbeat = () => Effect.die('a sync that ran no agent asked for a heartbeat')

        const merged = yield* agentStepExecutor({ rootDir, heartbeat, runAgent })(mergeStep(origin, branchHead))

        if (merged.status !== 'completed' || merged.revision === undefined) return yield* Effect.die('not merged')
        expect(yield* parents(origin, merged.revision)).toEqual([branchHead, main])
        expect(merged).toMatchObject({ syncedTarget: main, cleanSync: 'merged' })
        expect(merged.catchUp).toMatchObject({ from: branchHead, head: merged.revision, conflicted: [], rewritten: [] })

        const upToDate = yield* agentStepExecutor({ rootDir, heartbeat, runAgent })(
          work(origin, { id: 'attempt-3', stepKey: 'sync:2', baseRevision: merged.revision, mergeTarget: 'main' })
        )

        expect(upToDate).toMatchObject({
          status: 'completed',
          revision: merged.revision,
          syncedTarget: main,
          cleanSync: 'up_to_date'
        })
        expect(upToDate).not.toHaveProperty('catchUp')
        expect(yield* branchAt(origin)).toBe(merged.revision)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    const afterMerge = 'bun run db:rebase -- --target'

    /** A target whose `kitman.config.ts` declares `afterMerge`. */
    const declaringAfterMerge = {
      'kitman.config.ts': repositoryConfig(`{ commands: { 'after-merge': '${afterMerge}' } }`)
    }

    it.live("runs the repository's after-merge on a clean merge and pushes what it changed as rewritten", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead, main } = yield* movedOn('hello\n', declaringAfterMerge)
        const ran: { command: string; args: readonly string[]; merged: string }[] = []

        const synced = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.die('a sync that ran no agent asked for a heartbeat'),
          runAgent: () => Effect.die('a clean sync started the agent'),
          runAfterMerge: (_work, _repositoryHosts, worktree, command, args) =>
            Effect.gen(function* () {
              ran.push({
                command: command.command,
                args,
                merged: (yield* fs.readFileString(`${worktree}/TARGET.md`)).trim()
              })
              yield* fs.writeFileString(`${worktree}/MIGRATION.sql`, 'regenerated\n')

              return { exitCode: 0, output: 'rebased\n' }
            }).pipe(Effect.orDie)
        })(mergeStep(origin, branchHead))

        if (synced.status !== 'completed' || synced.revision === undefined) return yield* Effect.die('not merged')

        expect(ran).toEqual([{ command: afterMerge, args: [main], merged: 'only on main' }])
        expect(yield* branchAt(origin)).toBe(synced.revision)
        expect(yield* runCommand('git', ['-C', origin, 'show', `${synced.revision}:MIGRATION.sql`])).toBe(
          'regenerated\n'
        )
        const [mergeCommit] = yield* parents(origin, synced.revision)
        expect(yield* parents(origin, mergeCommit ?? '')).toEqual([branchHead, main])
        expect(synced).toMatchObject({ cleanSync: 'merged', syncedTarget: main })
        expect(synced.catchUp).toEqual({
          from: branchHead,
          head: synced.revision,
          conflicted: [],
          rewritten: ['MIGRATION.sql'],
          changed: ['MIGRATION.sql'],
          truncated: false
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live("runs the after-merge command of the target's kitman.config.ts in its directory", () =>
      Effect.gen(function* () {
        const { origin, rootDir, branchHead, main } = yield* movedOn('hello\n', {
          'kitman.config.ts': repositoryConfig(
            "{ commands: { 'after-merge': { command: 'make regenerate', directory: 'db' } } }"
          )
        })

        const ran: { command: string; workingDirectory?: string; args: readonly string[] }[] = []

        const synced = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.die('a sync that ran no agent asked for a heartbeat'),
          runAgent: () => Effect.die('a clean sync started the agent'),
          runAfterMerge: (_work, _repositoryHosts, _worktree, command, args) =>
            Effect.sync(() => {
              ran.push({ ...command, args })

              return { exitCode: 0, output: 'regenerated\n' }
            })
        })(mergeStep(origin, branchHead))

        expect(ran).toEqual([{ command: 'make regenerate', workingDirectory: 'db', args: [main] }])
        expect(synced).toMatchObject({ status: 'completed', cleanSync: 'merged', syncedTarget: main })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live("runs the target's conventional after-merge task after its setup task, without a kitman.config.ts", () =>
      Effect.gen(function* () {
        const { origin, rootDir, branchHead, main } = yield* movedOn('hello\n', {
          Makefile: 'setup:\n\t./prepare\nafter-merge:\n\t./regenerate\n',
          'package.json': '{"scripts":{"after-merge":"./regenerate.sh"}}'
        })

        const ran: { command: string; args: readonly string[]; setup: unknown }[] = []

        const synced = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.die('a sync that ran no agent asked for a heartbeat'),
          runAgent: () => Effect.die('a clean sync started the agent'),
          runAfterMerge: (_work, _repositoryHosts, _worktree, command, args, setup) =>
            Effect.sync(() => {
              ran.push({ command: command.command, args, setup })

              return { exitCode: 0, output: 'regenerated\n' }
            })
        })(mergeStep(origin, branchHead))

        expect(ran).toEqual([{ command: 'npm run after-merge', args: [main], setup: { command: 'make setup' } }])
        expect(synced).toMatchObject({ status: 'completed', cleanSync: 'merged', syncedTarget: main })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live(
      "fails the sync with its evaluation error, starting nothing, when the target's kitman.config.ts does not evaluate",
      () =>
        Effect.gen(function* () {
          const { origin, rootDir, branchHead } = yield* movedOn('hello\n', {
            'kitman.config.ts': repositoryConfig("{ commands: { 'after-merge': 7 } }")
          })

          const synced = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.die('a sync that failed asked for a heartbeat'),
            runAgent: () => Effect.die('a sync whose target does not evaluate started the agent'),
            runAfterMerge: () => Effect.die('a sync whose target does not evaluate ran its after-merge')
          })(mergeStep(origin, branchHead))

          expect(synced).toMatchObject({
            status: 'failed',
            failureSummary: expect.stringMatching(
              /^kitman\.config\.ts does not evaluate to a Repository Profile: commands\["after-merge"\]/u
            )
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('starts the agent with the output of a failing after-merge, having put back what it changed', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead, main } = yield* movedOn('hello\n', declaringAfterMerge)
        const notes: (readonly string[] | undefined)[] = []

        const synced = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              notes.push(session.notes)
              expect(yield* fs.exists(`${worktree}/HALF.sql`)).toBe(false)
              expect(yield* fs.readFileString(`${worktree}/README.md`)).toBe('build\n')
              expect(yield* fs.readFileString(`${worktree}/TARGET.md`)).toBe('only on main\n')
              yield* fs.writeFileString(`${worktree}/MIGRATION.sql`, 'settled by hand\n')

              return { status: 'finished' as const }
            }),
          runAfterMerge: (_work, _repositoryHosts, worktree) =>
            Effect.all([
              fs.writeFileString(`${worktree}/HALF.sql`, 'half\n'),
              fs.writeFileString(`${worktree}/README.md`, 'half\n'),
              fs.remove(`${worktree}/TARGET.md`)
            ]).pipe(
              Effect.as({ exitCode: 1, output: 'generating\nerror: column "name" created twice\n' }),
              Effect.orDie
            )
        })(mergeStep(origin, branchHead))

        if (synced.status !== 'completed' || synced.revision === undefined) return yield* Effect.die('not merged')

        expect(notes).toEqual([
          [
            [
              "Kitman's merge of `origin/main`: merged cleanly and committed.",
              `Kitman then ran the repository's after-merge command, \`bun run db:rebase -- --target ${main}\`, and it exited with 1, so Kitman put back what it changed. Its output ended:`,
              '```',
              'generating\nerror: column "name" created twice',
              '```',
              'Do what it could not, and leave the result in the workspace: Kitman commits it.'
            ].join('\n')
          ]
        ])
        expect(synced).toMatchObject({ cleanSync: 'merged' })
        expect(synced.catchUp?.rewritten).toEqual(['MIGRATION.sql'])
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    /** The note the agent starts with when a clean merge's after-merge comes to `runAfterMerge`. */
    const failedAfterMergeNote = (runAfterMerge: AfterMergeRun | undefined) =>
      Effect.gen(function* () {
        const { origin, rootDir, branchHead } = yield* movedOn('hello\n', declaringAfterMerge)
        const notes: string[] = []

        yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, _worktree, session) =>
            Effect.sync(() => notes.push(...(session.notes ?? []))).pipe(Effect.as({ status: 'finished' as const })),
          ...(runAfterMerge === undefined ? undefined : { runAfterMerge })
        })(mergeStep(origin, branchHead))

        return notes.join('\n')
      })

    const unfinished: readonly [string, AfterMergeRun | undefined, string, string][] = [
      ['a Runner that cannot run it', undefined, 'it could not run', 'This Runner cannot run it.'],
      [
        'one that could not start',
        () => Effect.fail(new AfterMergeUnrun({ message: 'the install failed' })),
        'it could not run',
        'the install failed'
      ],
      [
        'one that ran out of time',
        () => Effect.succeed({ exitCode: undefined, output: 'still generating' }),
        'it did not finish',
        'still generating'
      ]
    ]

    it.live.each(unfinished)('tells the agent about %s', ([, runAfterMerge, ended, output]) =>
      Effect.gen(function* () {
        const note = yield* failedAfterMergeNote(runAfterMerge)

        expect(note).toContain(`, and ${ended}, so Kitman put back what it changed. Its output ended:`)
        expect(note).toContain(`\`\`\`\n${output}\n\`\`\``)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live("gives the agent the last 4,000 characters of a failed after-merge's output, credentials redacted", () =>
      Effect.gen(function* () {
        const token = ['glpat', 'abcdefghij0123456789'].join('-')
        const end = `\nused ${token}\nfailed`

        const note = yield* failedAfterMergeNote(() =>
          Effect.succeed({ exitCode: 1, output: `${'x'.repeat(5000)}${end}` })
        )

        const output = note.split('```')[1]?.trim() ?? ''

        expect(output).toHaveLength(4000)
        expect(output).toMatch(/^x+\nused\[REDACTED:credential\]\nfailed$/)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('gives after-merge the commit it merged when another fetch has moved the target since', () =>
      Effect.gen(function* () {
        const { origin, rootDir, branchHead, main } = yield* movedOn('hello\n', declaringAfterMerge)
        const given: (readonly string[])[] = []

        const synced = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.die('a sync that ran no agent asked for a heartbeat'),
          runAgent: () => Effect.die('a clean sync started the agent'),
          runAfterMerge: (_work, _repositoryHosts, worktree, _command, args) =>
            runCommand('git', ['-C', worktree, 'update-ref', 'refs/remotes/origin/main', branchHead]).pipe(
              Effect.andThen(Effect.sync(() => given.push(args))),
              Effect.as({ exitCode: 0, output: '' }),
              Effect.orDie
            )
        })(mergeStep(origin, branchHead))

        expect(given).toEqual([[main]])
        expect(synced).toMatchObject({ status: 'completed', syncedTarget: main })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('starts an agent only for a conflict or a failing after-merge', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        let launches = 0
        let lastNotes: readonly string[] | undefined

        const sync = (
          moved: { readonly origin: string; readonly rootDir: string; readonly branchHead: string },
          after: { readonly exitCode?: number }
        ) =>
          agentStepExecutor({
            rootDir: moved.rootDir,
            heartbeat: () => Effect.succeed(answeredMerged),
            runAgent: (_work, worktree, session) =>
              Effect.sync(() => {
                launches += 1
                lastNotes = session.notes
              }).pipe(
                Effect.andThen(fs.writeFileString(`${worktree}/README.md`, 'settled\n')),
                Effect.as({ status: 'finished' as const })
              ),
            runAfterMerge: () => Effect.succeed({ exitCode: after.exitCode ?? 0, output: '' })
          })(mergeStep(moved.origin, moved.branchHead))

        const counted = (moved: Parameters<typeof sync>[0], after: Parameters<typeof sync>[1]) =>
          Effect.gen(function* () {
            const before = launches
            const outcome = yield* sync(moved, after)
            expect(outcome.status).toBe('completed')

            return launches - before
          })

        const clean = yield* movedOn('hello\n')
        const noAfterMerge = yield* counted(clean, {})
        const upToDate = yield* counted({ ...clean, branchHead: yield* branchAt(clean.origin) }, {})
        const passing = yield* counted(yield* movedOn('hello\n', declaringAfterMerge), {})
        const failing = yield* counted(yield* movedOn('hello\n', declaringAfterMerge), { exitCode: 2 })
        const conflicting = yield* movedOn('target\n', declaringAfterMerge)
        const conflict = yield* counted(conflicting, {})

        expect(lastNotes?.at(-1)?.split('\n').at(-1)).toBe(
          `Once they are settled, run the repository's after-merge command, \`bun run db:rebase -- --target ${conflicting.main}\`, before you answer merged.`
        )
        expect({ noAfterMerge, upToDate, passing, failing, conflict }).toEqual({
          noAfterMerge: 0,
          upToDate: 0,
          passing: 0,
          failing: 1,
          conflict: 1
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )
  })

  describe('an applyChange Step', () => {
    type Merged =
      | 'merge commit'
      | 'squash'
      | 'rebase'
      | 'fast-forward'
      | 'fast-forward of a synced head'
      | 'squash of a head that picked a fix from main'
      | 'squash of a head that picked the fix main last committed'
      | 'squash of a head that picked the fix main last committed after its last commit'
      | 'rebase of a head that picked a fix from main'
      | 'rebase of a head that picked the fix main last committed'
      | 'squash after main picked its first commit'
      | 'squash after main picked its first commit and moved on'
      | 'rebase of a head that picked a fix main merged'
      | 'rebase of a head stacked on one rebased before main moved on'
      | 'rebase of a head committed ahead of the forge'
      | 'rebase of a head with only its first commit ahead of the forge'
      | 'rebase of a newer head that inserted and appended commits'
      | 'rebase of a newer head that reworded its last commit'
      | 'rebase of a newer head committed ahead of the forge that appended a commit'
      | 'rebase of a newer head committed ahead of the forge that inserted and appended commits'
      | 'rebase of a newer head committed ahead of the forge that dropped a commit and appended one'

    /** A clone of a new forge to write history in. With a `date`, git commits at that date. */
    const history = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-elsewhere-' })

      const gitAt = (date: string | undefined, ...args: string[]) =>
        Effect.map(
          runCommand(
            'git',
            ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args],
            date === undefined ? {} : { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }
          ),
          out => out.trim()
        )

      const git = (...args: string[]) => gitAt(undefined, ...args)

      /** Keeps the commits' own author date, as git does. */
      const pickAt = (date: string, ...commits: string[]) =>
        runCommand(
          'git',
          ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', 'cherry-pick', ...commits],
          { env: { GIT_COMMITTER_DATE: date } }
        )

      const commit = (file: string, content: string, message: string, date?: string) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(`${elsewhere}/${file}`, content)
          yield* git('add', '--all')
          yield* gitAt(date, 'commit', '--quiet', '-m', message)

          return yield* git('rev-parse', 'HEAD')
        })

      yield* runCommand('git', ['clone', '--quiet', origin, elsewhere])

      return { origin, rootDir, git, gitAt, pickAt, commit }
    })

    /**
     * A forge whose `main` merged a ChangeRequest from `feature` as `how`, after `main` moved on with a file of its own
     * unless it last committed a fix. `release` forked before both, and holds `releaseFeature` as FEATURE.md when given,
     * to conflict with the change. `head` is the head Kitman recorded, which a newer head's merge leaves behind.
     */
    const mergedChange = (how: Merged, releaseFeature?: string) =>
      Effect.gen(function* () {
        const { origin, rootDir, git, commit } = yield* history

        yield* git('checkout', '--quiet', '-b', 'release')

        if (releaseFeature !== undefined) yield* commit('FEATURE.md', releaseFeature, 'release has its own')

        yield* git('push', '--quiet', 'origin', 'release')
        yield* git('checkout', '--quiet', '-b', 'feature', 'main')

        const stacked = how === 'rebase of a head stacked on one rebased before main moved on'
        const dropped = how.endsWith('that dropped a commit and appended one')
        const parent = stacked ? yield* commit('PARENT.md', 'parent\n', 'parent') : undefined

        if (dropped) yield* commit('DROPPED.md', 'dropped\n', 'dropped')

        const ahead = how.includes('ahead of the forge') ? '2099-01-01T00:00:00Z' : undefined
        const mainPicksFirst = how.startsWith('squash after main picked its first commit')

        // A pick in the second of its original cannot be told from the head's pick of it.
        const first = yield* commit(
          'FEATURE.md',
          'one\n',
          'feature one',
          mainPicksFirst ? '2020-01-01T00:00:00Z' : ahead
        )

        const fixLast = how.includes('picked the fix main last committed')
        const pickedLast = how.endsWith('after its last commit')

        const pickMainFix = Effect.gen(function* () {
          yield* git('checkout', '--quiet', 'main')
          const fix = yield* commit('FIX.md', 'fixed\n', 'main fix', '2020-01-01T00:00:00Z')
          yield* git('checkout', '--quiet', 'feature')
          yield* git('cherry-pick', fix)
        })

        if (how.endsWith('of a head that picked a fix from main') || (fixLast && !pickedLast)) yield* pickMainFix

        if (how === 'rebase of a head that picked a fix main merged') {
          yield* git('checkout', '--quiet', '-b', 'fix', 'main')
          const fix = yield* commit('FIX.md', 'fixed\n', 'merged fix', '2020-01-01T00:00:00Z')
          yield* git('checkout', '--quiet', 'main')
          yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge fix', 'fix')
          yield* git('checkout', '--quiet', 'feature')
          yield* git('cherry-pick', fix)
        }

        let head = yield* commit(
          'FEATURE.md',
          'one\ntwo\n',
          'feature two',
          how.includes('committed ahead of the forge') ? ahead : undefined
        )

        if (pickedLast) {
          yield* pickMainFix
          head = yield* git('rev-parse', 'HEAD')
        }

        yield* git('push', '--quiet', 'origin', 'feature')

        let recorded = head

        if (how.endsWith('that inserted and appended commits')) {
          yield* git('reset', '--quiet', '--hard', first)
          yield* commit('MID.md', 'mid\n', 'inserted')
          yield* git('cherry-pick', recorded)
          yield* commit('THIRD.md', 'third\n', 'appended')
          head = yield* git('rev-parse', 'HEAD')
        }

        if (how.endsWith('that appended a commit')) {
          yield* commit('THIRD.md', 'third\n', 'appended')
          head = yield* git('rev-parse', 'HEAD')
        }

        if (dropped) {
          yield* git('reset', '--quiet', '--hard', 'main')
          yield* git('cherry-pick', first, recorded)
          yield* commit('THIRD.md', 'third\n', 'appended')
          head = yield* git('rev-parse', 'HEAD')
        }

        if (how === 'rebase of a newer head that reworded its last commit') {
          yield* git('commit', '--quiet', '--amend', '-m', 'feature two, reworded')
          head = yield* git('rev-parse', 'HEAD')
        }

        yield* git('checkout', '--quiet', 'main')

        if (parent !== undefined) {
          yield* commit('EARLIER.md', 'before the parent\n', 'main moves on before the parent')
          yield* git('cherry-pick', parent)
        }

        if (how !== 'fast-forward' && !fixLast) yield* commit('OTHER.md', 'only on main\n', 'main moves on')

        if (how === 'fast-forward of a synced head') {
          yield* git('checkout', '--quiet', 'feature')
          yield* git('merge', '--quiet', '--no-ff', '-m', 'Sync main', 'main')
          head = yield* git('rev-parse', 'HEAD')
          recorded = head
          yield* git('push', '--quiet', 'origin', 'feature')
          yield* git('checkout', '--quiet', 'main')
          yield* git('merge', '--quiet', '--ff-only', 'feature')
        }

        if (how === 'merge commit') yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge feature', 'feature')

        if (mainPicksFirst) yield* git('cherry-pick', first)

        if (how.endsWith('and moved on')) yield* commit('LATER.md', 'later\n', 'main moves on after the pick')

        if (how === 'squash' || how.startsWith('squash ')) {
          // Both sides added FEATURE.md when main picked its first commit, so the squash takes the head's.
          yield* git('merge', '--quiet', '--squash', '-X', 'theirs', 'feature')
          yield* git('commit', '--quiet', '-m', 'Feature, squashed')
        }

        if (how === 'rebase') yield* git('cherry-pick', first, head)

        // A forge's rebase drops the head's pick of a commit the target already has.
        if (
          how === 'rebase of a head that picked a fix from main' ||
          how === 'rebase of a head that picked a fix main merged' ||
          how === 'rebase of a head that picked the fix main last committed'
        )
          yield* git('cherry-pick', first, head)

        if ((stacked || how.includes('ahead of the forge')) && !how.startsWith('rebase of a newer head'))
          yield* git('cherry-pick', first, head)

        if (how.startsWith('rebase of a newer head')) yield* git('cherry-pick', `main..${head}`)

        if (how === 'fast-forward') yield* git('merge', '--quiet', '--ff-only', 'feature')

        yield* git('push', '--quiet', 'origin', 'main')

        const onMain = (file: string, content: string, message: string) =>
          Effect.andThen(commit(file, content, message), git('push', '--quiet', 'origin', 'main'))

        return {
          origin,
          rootDir,
          git,
          commit,
          revision: yield* git('rev-parse', 'HEAD'),
          head: recorded,
          first,
          onMain
        }
      })

    const applyStep = (
      origin: string,
      change: NonNullable<AgentStepWorkUnit['applyChange']>,
      onto: 'release' | 'main' = 'release'
    ) => work(origin, { id: 'attempt-2', stepKey: 'apply', baseRevision: `origin/${onto}`, applyChange: change })

    const runBranch = (origin: string) =>
      Effect.map(runCommand('git', ['-C', origin, 'rev-parse', 'refs/heads/kitman/run/run-1']), out => out.trim())

    const fileAt = (origin: string, revision: string, file: string) =>
      Effect.exit(runCommand('git', ['-C', origin, 'show', `${revision}:${file}`]))

    const noAgent: AgentStepRun = () => Effect.die('no agent should start')

    it.effect.each([['merge commit'], ['squash'], ['rebase']] as const)(
      'applies a ChangeRequest merged as a %s to another branch with no agent, as the same change',
      ([how]) =>
        Effect.gen(function* () {
          const { origin, rootDir, revision, head } = yield* mergedChange(how)

          const applied = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: noAgent
          })(applyStep(origin, { revision, head }))

          if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

          expect(applied.appliedChange).toEqual({ status: 'applied', revision: applied.revision, clean: true })
          expect(yield* runBranch(origin)).toBe(applied.revision)
          expect(yield* fileAt(origin, applied.revision, 'FEATURE.md')).toEqual(Exit.succeed('one\ntwo\n'))
          expect(Exit.isFailure(yield* fileAt(origin, applied.revision, 'OTHER.md'))).toBe(true)

          expect(yield* runCommand('git', ['-C', origin, 'rev-list', '--count', `release..${applied.revision}`])).toBe(
            '1\n'
          )
          expect(yield* runCommand('git', ['-C', origin, 'log', '-1', '--format=%an <%ae>', applied.revision])).toBe(
            'Else <else@example.test>\n'
          )
          expect(yield* signOffs(origin, applied.revision)).toEqual([])
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live.each([
      ['applies cleanly', undefined],
      ['an agent settles', 'release\n']
    ] as const)("signs off a change that %s when the base branch's file asks for it", ([, releaseFeature]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, revision, head } = yield* mergedChange('squash', releaseFeature)

        yield* committed(origin, 'main', { 'kitman.config.ts': repositoryConfig('{ signOff: true }') })

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed({ ...submitted, outputMerged: true }),
          runAgent: (_work, worktree) =>
            fs
              .writeFileString(`${worktree}/FEATURE.md`, 'release\none\ntwo\n')
              .pipe(Effect.as({ status: 'finished' as const }))
        })(applyStep(origin, { revision, head }))

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        expect(applied.appliedChange).toMatchObject({ status: 'applied', clean: releaseFeature === undefined })
        expect(yield* signOffs(origin, applied.revision)).toEqual(['Kitman <runner@kitman.invalid>'])
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('names each commit a rebase replayed in the one commit that applies them', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange('rebase')

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head }))

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        const message = yield* runCommand('git', ['-C', origin, 'log', '-1', '--format=%B', applied.revision])

        expect(message).toContain(`Apply 2 commits up to ${revision}`)
        expect(message).toContain('- feature one\n- feature two')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fetches a head no branch holds any more, as when the merged branch was deleted', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange('squash')

        yield* runCommand('git', ['-C', origin, 'update-ref', 'refs/pull/1/head', head])
        yield* runCommand('git', ['-C', origin, 'branch', '--quiet', '-D', 'feature'])

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head }))

        expect(applied).toMatchObject({ status: 'completed', appliedChange: { status: 'applied', clean: true } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect("fails when Kitman refuses the fetch of the change's head, rather than call the head unreadable", () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange('squash')

        yield* runCommand('git', ['-C', origin, 'update-ref', 'refs/pull/1/head', head])
        yield* runCommand('git', ['-C', origin, 'branch', '--quiet', '-D', 'feature'])

        let asked = 0

        const failure = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          // The checkout's own fetch is allowed; the head's is the next one.
          forgeAccess: () =>
            Effect.suspend(() =>
              ++asked === 1
                ? Effect.undefined
                : Effect.fail(new KitmanAnswer({ message: 'Not held', code: 'stale_lease', status: 409 }))
            ),
          runAgent: noAgent
        })(applyStep(origin, { revision, head })).pipe(Effect.flip)

        expect(failure).toMatchObject({ name: 'ForgeAccessRefused', code: 'stale_lease', message: 'Not held' })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fetches a merge revision no branch holds any more, as when its target was deleted', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange('squash')

        yield* runCommand('git', ['-C', origin, 'update-ref', 'refs/kept/1', revision])
        yield* runCommand('git', ['-C', origin, 'update-ref', 'refs/heads/main', `${revision}^`])

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head }))

        expect(applied).toMatchObject({ status: 'completed', appliedChange: { status: 'applied', clean: true } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([['fast-forward'], ['fast-forward of a synced head']] as const)(
      'fails a %s, which leaves nothing that says where the change starts',
      ([how]) =>
        Effect.gen(function* () {
          const { origin, rootDir, revision, head } = yield* mergedChange(how)

          const result = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: noAgent
          })(applyStep(origin, { revision, head }))

          expect(result).toMatchObject({
            status: 'failed',
            failureSummary: expect.stringContaining('merged by fast-forward')
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['squash of a head that picked a fix from main'],
      ['squash of a head that picked the fix main last committed'],
      ['squash of a head that picked the fix main last committed after its last commit'],
      ['rebase of a head that picked a fix from main'],
      ['rebase of a head that picked a fix main merged'],
      ['rebase of a head that picked the fix main last committed']
    ] as const)('applies the %s, which main committed first, without the fix', ([how]) =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange(how)

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head }))

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        expect(applied.appliedChange).toMatchObject({ status: 'applied', clean: true })
        expect(yield* fileAt(origin, applied.revision, 'FEATURE.md')).toEqual(Exit.succeed('one\ntwo\n'))
        expect(Exit.isFailure(yield* fileAt(origin, applied.revision, 'FIX.md'))).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fails a fast-forward whose recorded head is older than the merge revision', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, first } = yield* mergedChange('fast-forward')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head: first }))

        expect(result).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('merged by fast-forward')
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fails a rebase whose recorded head is older than the commits it replayed, applying none of them', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, first } = yield* mergedChange('rebase')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head: first }))

        expect(result).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('cannot tell which commits are the change')
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    const notInOrder = "not all of the head's own commits in order"
    const copiedFirst = 'committed before their copies on the head'
    const copiesBelow = 'The target holds copies of the own commits of the head'

    it.effect.each([
      ['rebase of a head stacked on one rebased before main moved on', notInOrder],
      ['rebase of a head committed ahead of the forge', copiedFirst],
      ['rebase of a head with only its first commit ahead of the forge', copiedFirst],
      ['rebase of a newer head that inserted and appended commits', copiesBelow],
      ['rebase of a newer head that reworded its last commit', copiesBelow],
      ['rebase of a newer head committed ahead of the forge that appended a commit', copiesBelow],
      ['rebase of a newer head committed ahead of the forge that inserted and appended commits', copiesBelow],
      ['rebase of a newer head committed ahead of the forge that dropped a commit and appended one', copiesBelow],
      ['squash after main picked its first commit', copiesBelow],
      ['squash after main picked its first commit and moved on', copiesBelow]
    ] as const)('fails a %s, applying none of its commits rather than its tip alone', ([how, reason]) =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange(how, 'one\n')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head }))

        expect(result).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining(reason)
        })
        expect(Exit.isFailure(yield* Effect.exit(runBranch(origin)))).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([['merge commit'], ['squash'], ['rebase']] as const)(
      'commits nothing to a branch that already has a change merged as a %s',
      ([how]) =>
        Effect.gen(function* () {
          const { origin, rootDir, revision, head } = yield* mergedChange(how)

          const result = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: noAgent
          })(applyStep(origin, { revision, head }, 'main'))

          expect(result).toMatchObject({ status: 'completed', revision, appliedChange: { status: 'already' } })
          expect(yield* runBranch(origin)).toBe(revision)
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect(
      'reverts the change out of a branch that has it, and finds a branch that never had it already without',
      () =>
        Effect.gen(function* () {
          const { origin, rootDir, revision, head } = yield* mergedChange('merge commit')
          const executor = agentStepExecutor({ rootDir, heartbeat: () => Effect.succeed(submitted), runAgent: noAgent })

          const reverted = yield* executor(applyStep(origin, { revision, head, revert: true }, 'main'))

          if (reverted.status !== 'completed' || reverted.revision === undefined)
            return yield* Effect.die('not reverted')

          expect(reverted.appliedChange).toEqual({ status: 'applied', revision: reverted.revision, clean: true })
          expect(Exit.isFailure(yield* fileAt(origin, reverted.revision, 'FEATURE.md'))).toBe(true)
          expect(yield* fileAt(origin, reverted.revision, 'OTHER.md')).toEqual(Exit.succeed('only on main\n'))
          expect(yield* runCommand('git', ['-C', origin, 'log', '-1', '--format=%s', reverted.revision])).toBe(
            'Revert "Merge feature"\n'
          )

          const never = yield* executor(
            work(origin, {
              id: 'attempt-3',
              stepKey: 'apply',
              baseRevision: 'origin/release',
              branch: 'kitman/run/run-2',
              applyChange: { revision, head, revert: true }
            })
          )

          expect(never).toMatchObject({ status: 'completed', appliedChange: { status: 'already' } })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([[true], [false]] as const)(
      'has the agent settle a conflicting revert, and commits it only when it answers applied (%s)',
      ([answeredApplied]) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { origin, rootDir, revision, head, onMain } = yield* mergedChange('squash')
          yield* onMain('FEATURE.md', 'one\ntwo\nthree\n', 'main builds on the feature')
          const main = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'main'])).trim()

          const result = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed({ ...submitted, outputMerged: answeredApplied }),
            runAgent: (_work, worktree, session) =>
              Effect.gen(function* () {
                expect(session.notes?.join('\n')).toContain(`Kitman's revert of ${revision}: it conflicts`)
                yield* fs.writeFileString(`${worktree}/FEATURE.md`, 'three\n')

                return { status: 'finished' as const }
              })
          })(applyStep(origin, { revision, head, revert: true }, 'main'))

          if (result.status !== 'completed' || result.revision === undefined) return yield* Effect.die('not completed')

          if (!answeredApplied) {
            expect(result.revision).toBe(main)
            expect(result).not.toHaveProperty('appliedChange')

            return
          }

          expect(result.appliedChange).toEqual({ status: 'applied', revision: result.revision, clean: false })
          expect(yield* fileAt(origin, result.revision, 'FEATURE.md')).toEqual(Exit.succeed('three\n'))
          expect(yield* runCommand('git', ['-C', origin, 'log', '-1', '--format=%s', result.revision])).toBe(
            'Revert "Feature, squashed"\n'
          )
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('has the agent settle a conflict in its files, and commits them as it left them', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, revision, head } = yield* mergedChange('squash', 'release\n')
        const notes: (readonly string[] | undefined)[] = []

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed({ ...submitted, outputMerged: true }),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              notes.push(session.notes)
              expect(yield* fs.readFileString(`${worktree}/FEATURE.md`)).toContain('<<<<<<< ')
              yield* fs.writeFileString(`${worktree}/FEATURE.md`, 'release\none\ntwo\n')

              return { status: 'finished' as const }
            })
        })(applyStep(origin, { revision, head }))

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        expect(notes).toEqual([
          [
            [
              `Kitman's cherry-pick of ${revision}: it conflicts, and stays uncommitted until you answer.`,
              '- FEATURE.md: it holds conflict markers.',
              'Answer applied and Kitman commits these files as you leave them, a file you deleted as deleted; answer conflict and Kitman puts the branch back as it was.'
            ].join('\n')
          ]
        ])
        expect(applied.appliedChange).toEqual({ status: 'applied', revision: applied.revision, clean: false })
        expect(yield* fileAt(origin, applied.revision, 'FEATURE.md')).toEqual(Exit.succeed('release\none\ntwo\n'))
        expect(yield* runCommand('git', ['-C', origin, 'log', '-1', '--format=%s', applied.revision])).toBe(
          'Feature, squashed\n'
        )
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('leaves the branch as it was when the agent cannot settle the conflict', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, revision, head } = yield* mergedChange('squash', 'release\n')
        const release = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'release'])).trim()

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            fs
              .writeFileString(`${worktree}/FEATURE.md`, 'half settled\n')
              .pipe(Effect.as({ status: 'finished' as const }))
        })(applyStep(origin, { revision, head }))

        expect(result).toMatchObject({ status: 'completed', revision: release })
        expect(result).not.toHaveProperty('appliedChange')
        expect(yield* runBranch(origin)).toBe(release)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fails the attempt and leaves the branch as it was when the agent answers applied over a marker', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange('squash', 'release\n')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed({ ...submitted, outputMerged: true }),
          runAgent: () => Effect.succeed({ status: 'finished' as const })
        })(applyStep(origin, { revision, head }))

        expect(result).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('left conflict markers in FEATURE.md')
        })
        // A failed attempt pushes nothing to the Run's branch.
        expect(Exit.isFailure(yield* Effect.exit(runBranch(origin)))).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    const noon = '2026-01-01T12:00:00Z'
    const ahead = '2099-01-01T00:00:00Z'

    const pushed = (git: (...args: string[]) => ReturnType<typeof runCommand>, ...branches: string[]) =>
      Effect.andThen(git('push', '--quiet', 'origin', 'main', ...branches), git('rev-parse', 'main'))

    const applyOnto = (
      forged: { readonly origin: string; readonly rootDir: string },
      change: { readonly revision: string; readonly head: string; readonly revert?: boolean },
      onto: 'release' | 'main' = 'release'
    ) =>
      agentStepExecutor({
        rootDir: forged.rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: noAgent
      })(applyStep(forged.origin, change, onto))

    it.effect.each([
      ['between its own commits, in the same second', ['one', 'fix 1', 'two'], noon],
      ['after its own commits, in the same second', ['one', 'two', 'fix 1'], noon],
      ['two fixes after its own commits', ['one', 'two', 'fix 1', 'fix 2'], '2020-01-01T00:00:00Z'],
      ['two fixes after its own commits, in the same second', ['one', 'two', 'fix 1', 'fix 2'], noon]
    ] as const)('applies a squash right above the fix its head picked %s', ([, head, fixedAt]) =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, gitAt, pickAt, commit } = forged
        const fixes = new Map<string, string>()

        yield* git('push', '--quiet', 'origin', 'main:release')
        yield* git('branch', 'feature', 'main')

        for (const fix of head.filter(name => name.startsWith('fix')))
          fixes.set(fix, yield* commit(`${fix}.md`, `${fix}\n`, fix, fixedAt))

        yield* git('checkout', '--quiet', 'feature')

        for (const name of head) {
          const fix = fixes.get(name)

          if (fix === undefined) yield* commit(`${name}.md`, `${name}\n`, name, noon)
          else yield* pickAt(noon, fix)
        }

        yield* git('checkout', '--quiet', 'main')
        yield* git('merge', '--quiet', '--squash', 'feature')
        yield* gitAt(noon, 'commit', '--quiet', '-m', 'squashed')

        const revision = yield* pushed(git, 'feature')
        const applied = yield* applyOnto(forged, { revision, head: yield* git('rev-parse', 'feature') })

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die(applied)

        const changed = yield* runCommand('git', [
          '-C',
          forged.origin,
          'diff',
          '--name-only',
          'release',
          applied.revision
        ])

        expect(changed).toBe('one.md\ntwo.md\n')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['dropped its first commit and appended one', ahead, ['two', 'three']],
      ['wrote its last two commits anew', ahead, ['one', 'two, anew', 'three, anew'], ['one', 'two', 'three']],
      ['appended two commits', ahead, ['one', 'two', 'three', 'four']],
      ['reworded its last commit', ahead, ['one', 'two, reworded']],
      ['wrote its last commit anew', ahead, ['one', 'two, anew'], ['one', 'two']],
      ['reworded its last commit in the same second', noon, ['one', 'two, reworded']]
    ] as const)(
      'fails a rebase of a newer head that %s, rather than apply part of it',
      ([, committedAt, newer, recorded = ['one', 'two']]) =>
        Effect.gen(function* () {
          const forged = yield* history
          const { git, gitAt, pickAt, commit } = forged

          yield* git('push', '--quiet', 'origin', 'main:release')
          yield* git('checkout', '--quiet', '-b', 'feature')

          const own = new Map<string, string>()

          for (const name of recorded) own.set(name, yield* commit(`${name}.md`, `${name}\n`, name, committedAt))

          const head = yield* git('rev-parse', 'HEAD')

          yield* git('checkout', '--quiet', 'main')
          yield* commit('OTHER.md', 'other\n', 'main moves on', noon)

          for (const name of newer) {
            const original = own.get(name)

            if (original !== undefined) yield* pickAt(noon, original)
            else if (name.endsWith('reworded')) {
              yield* pickAt(noon, 'feature')
              yield* gitAt(noon, 'commit', '--quiet', '--amend', '-m', name)
            } else {
              const [file = name] = name.split(',')
              yield* commit(`${file}.md`, `${file}\n`, name, noon)
            }
          }

          const revision = yield* pushed(git, 'feature')

          expect(yield* applyOnto(forged, { revision, head })).toMatchObject({
            status: 'failed',
            failureSummary: expect.stringContaining('cannot tell which commits are the change')
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect(
      "fails a squash after the target picked one of the head's own commits, rather than leave that one out",
      () =>
        Effect.gen(function* () {
          const forged = yield* history
          const { git, pickAt, commit } = forged

          yield* git('push', '--quiet', 'origin', 'main:release')
          yield* git('checkout', '--quiet', '-b', 'feature')
          const one = yield* commit('one.md', 'one\n', 'one', noon)
          yield* commit('two.md', 'two\n', 'two', noon)
          yield* git('checkout', '--quiet', 'main')
          yield* pickAt('2026-01-01T12:00:01Z', one)
          yield* git('merge', '--quiet', '--squash', 'feature')
          yield* git('commit', '--quiet', '-m', 'squashed')

          const revision = yield* pushed(git, 'feature')

          expect(yield* applyOnto(forged, { revision, head: yield* git('rev-parse', 'feature') })).toMatchObject({
            status: 'failed',
            failureSummary: expect.stringContaining(copiesBelow)
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('applies every commit of a rebase whose messages hold control characters', () =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged

        yield* git('push', '--quiet', 'origin', 'main:release')
        yield* git('checkout', '--quiet', '-b', 'feature')
        yield* commit('one.md', 'one\n', 'one\x1e with a record\x1f and a field separator')
        yield* commit('two.md', 'two\n', 'two\n\n\x1e\n\nmore')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'other\n', 'main moves on')
        yield* git('cherry-pick', 'main..feature')

        const revision = yield* pushed(git, 'feature')
        const applied = yield* applyOnto(forged, { revision, head: yield* git('rev-parse', 'feature') })

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        expect(yield* fileAt(forged.origin, applied.revision, 'one.md')).toEqual(Exit.succeed('one\n'))
        expect(yield* fileAt(forged.origin, applied.revision, 'two.md')).toEqual(Exit.succeed('two\n'))
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['merge commit', true],
      ['squash', true],
      ['squash', false],
      ['rebase', false]
    ] as const)('applies a %s again on the branch it merged into, once reverted there (named: %s)', ([how, named]) =>
      Effect.gen(function* () {
        const forged = yield* mergedChange(how)
        const { revision, head, git } = forged

        if (named) yield* git('revert', '--no-edit', ...(how === 'merge commit' ? ['-m', '1'] : []), revision)
        else {
          yield* git('rm', '--quiet', 'FEATURE.md')
          yield* git('commit', '--quiet', '-m', 'without the feature')
        }

        yield* pushed(git)

        const applied = yield* applyOnto(forged, { revision, head }, 'main')

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        expect(applied.appliedChange).toMatchObject({ status: 'applied', clean: true })
        expect(yield* fileAt(forged.origin, applied.revision, 'FEATURE.md')).toEqual(Exit.succeed('one\ntwo\n'))

        yield* git('fetch', '--quiet', 'origin')
        yield* git('push', '--quiet', 'origin', `${applied.revision}:main`)

        const again = yield* applyOnto(forged, { revision, head }, 'main')

        expect(again).toMatchObject({ status: 'completed', appliedChange: { status: 'already' } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      [
        'built on',
        ({ onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          onMain('FEATURE.md', 'uno\ntwo\nthree\n', 'main builds on it')
      ],
      [
        'moved',
        ({ git }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          Effect.andThen(git('mv', 'FEATURE.md', 'MOVED.md'), git('commit', '--quiet', '-m', 'moved'))
      ],
      [
        'reverted and reapplied',
        ({ git, onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          git('revert', '--no-edit', 'HEAD').pipe(
            Effect.andThen(git('revert', '--no-edit', 'HEAD')),
            Effect.andThen(onMain('FEATURE.md', 'uno\ntwo\n', 'main builds on it'))
          )
      ],
      [
        'took out a line of its own with the text of one of the change',
        ({ onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          onMain('FEATURE.md', 'one\ntwo\ntwo\n', 'main adds its own line').pipe(
            Effect.andThen(onMain('FEATURE.md', 'one\ntwo\n', 'main takes its own line out')),
            Effect.andThen(onMain('FEATURE.md', 'uno\ntwo\n', 'main builds on it'))
          )
      ]
    ] as const)('finds a change the branch since %s already there, starting no agent', ([, then]) =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        yield* then(forged)
        const main = yield* pushed(forged.git)

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head }, 'main')).toMatchObject({
          status: 'completed',
          revision: main,
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      [
        'cut a line of it',
        ({ onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          onMain('FEATURE.md', 'one\n', 'main cuts a line')
      ],
      [
        'removed its file and wrote its own',
        ({ git, onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          git('rm', '--quiet', 'FEATURE.md').pipe(
            Effect.andThen(git('commit', '--quiet', '-m', 'main removes it')),
            Effect.andThen(onMain('FEATURE.md', 'its own\n', 'main writes its own'))
          )
      ],
      [
        'rewrote all of its file, removed it and wrote its own',
        ({ git, onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          onMain('FEATURE.md', 'uno\ndos\n', 'main rewrites it').pipe(
            Effect.andThen(git('rm', '--quiet', 'FEATURE.md')),
            Effect.andThen(git('commit', '--quiet', '-m', 'main removes it')),
            Effect.andThen(onMain('FEATURE.md', 'its own\n', 'main writes its own'))
          )
      ]
    ] as const)('has the agent settle a change after the branch %s by hand', ([, then]) =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        yield* then(forged)
        yield* pushed(forged.git)
        let started = false

        const result = yield* agentStepExecutor({
          rootDir: forged.rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
        })(applyStep(forged.origin, { revision: forged.revision, head: forged.head }, 'main'))

        expect(started).toBe(true)
        expect(result).not.toMatchObject({ appliedChange: { status: 'already' } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('finds a rebase already on a branch that picked each of its commits and built on them', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('rebase')
        const { git, revision, head } = forged

        yield* git('checkout', '--quiet', 'release')
        yield* git('commit', '--quiet', '--allow-empty', '-m', 'release moves on')
        yield* git('cherry-pick', `${revision}~2..${revision}`)
        yield* git('mv', 'FEATURE.md', 'MOVED.md')
        yield* git('commit', '--quiet', '-m', 'moved')
        yield* git('push', '--quiet', 'origin', 'release')

        expect(yield* applyOnto(forged, { revision, head })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('has the agent settle a change whose place was rewritten after its revert', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        yield* forged.git('revert', '--no-edit', 'HEAD')
        yield* forged.onMain('FEATURE.md', 'something else\n', 'main writes its own')
        let started = false

        yield* agentStepExecutor({
          rootDir: forged.rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
        })(applyStep(forged.origin, { revision: forged.revision, head: forged.head }, 'main'))

        expect(started).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('applies a change again after the branch moved its file and cut a line of it', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        yield* forged.git('mv', 'FEATURE.md', 'MOVED.md')
        yield* forged.git('commit', '--quiet', '-m', 'moved')
        yield* forged.onMain('MOVED.md', 'one\n', 'main cuts a line')

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head }, 'main')).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'applied' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    /** The blank line main takes out reads the same as one the change adds. */
    const squashThenOwnBlankCut = (file: string) =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged

        yield* commit(file, 'a\n\nb\n', 'main writes the file')
        yield* git('checkout', '--quiet', '-b', 'feature')
        yield* commit(file, 'a\n\nb\n\nc\n', 'feature adds c')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--squash', 'feature')
        yield* git('commit', '--quiet', '-m', 'Feature, squashed')
        const revision = yield* git('rev-parse', 'HEAD')
        yield* commit(file, 'a\nb\n\nc\n', 'main takes out its own blank line')
        yield* commit(file, 'a\nb\n\nc2\n', 'main builds on c')
        yield* pushed(git, 'feature')

        return { ...forged, revision, head: yield* git('rev-parse', 'feature') }
      })

    it.effect.each([['CODE.md'], ['my file']] as const)(
      'finds a change already there after the branch took out its own line with the text of one of it, in %s',
      ([file]) =>
        Effect.gen(function* () {
          const forged = yield* squashThenOwnBlankCut(file)

          expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head }, 'main')).toMatchObject({
            status: 'completed',
            appliedChange: { status: 'already' }
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('has the agent settle a revert in a file whose path has a space, after the branch built on it', () =>
      Effect.gen(function* () {
        const forged = yield* squashThenOwnBlankCut('my file')
        let started = false

        yield* agentStepExecutor({
          rootDir: forged.rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
        })(applyStep(forged.origin, { revision: forged.revision, head: forged.head, revert: true }, 'main'))

        expect(started).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([['my file'], ['naïve.md']] as const)(
      'has the agent settle a change after the branch removed the file %s it wrote in',
      ([file]) =>
        Effect.gen(function* () {
          const forged = yield* squashThenOwnBlankCut(file)
          yield* forged.git('rm', '--quiet', '--', file)
          yield* forged.git('commit', '--quiet', '-m', 'main removes the file')
          yield* pushed(forged.git)
          let started = false

          yield* agentStepExecutor({
            rootDir: forged.rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
          })(applyStep(forged.origin, { revision: forged.revision, head: forged.head }, 'main'))

          expect(started).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    /** A squash on `main` that adds the file named by `name`'s bytes, which main then replaces with another. */
    const squashThenReplaced = (name: Uint8Array) =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git } = forged
        const quoted = `$'${[...name].map(byte => `\\x${byte.toString(16).padStart(2, '0')}`).join('')}'`
        const top = yield* git('rev-parse', '--show-toplevel')

        // Through the index, which takes the name's bytes as they are: a check's sandbox lost the file the shell named.
        const commitFile = (content: string | undefined, message: string) =>
          Effect.gen(function* () {
            const write =
              content === undefined
                ? `git update-index --force-remove -- ${quoted}`
                : `git update-index --add --cacheinfo 100644 "$(printf %s "$1" | git hash-object -w --stdin)" ${quoted}`

            yield* runCommand('bash', ['-c', `cd "$0" && ${write}`, top, content ?? ''])
            yield* git('commit', '--quiet', '-m', message)
            yield* git('reset', '--hard', '--quiet')
          })

        yield* git('checkout', '--quiet', '-b', 'feature')
        yield* commitFile('feature\n', 'feature adds the file')
        yield* git('checkout', '--quiet', 'main')
        yield* forged.commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--squash', 'feature')
        yield* git('commit', '--quiet', '-m', 'Feature, squashed')
        const revision = yield* git('rev-parse', 'HEAD')
        yield* commitFile(undefined, 'main removes the file')
        yield* commitFile('unrelated\n', 'main writes another file there')
        yield* pushed(git, 'feature')

        return { ...forged, revision, head: yield* git('rev-parse', 'feature') }
      })

    const unquotedPaths = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.quotePath', GIT_CONFIG_VALUE_0: 'false' }

    /** The Runner's git inherits the process environment. */
    const setEnvironment = (values: Readonly<Record<string, string | undefined>>) => {
      const environment = process.env
      const before = Object.fromEntries(Object.keys(values).map(key => [key, environment[key]]))

      for (const [key, value] of Object.entries(values))
        if (value === undefined) delete environment[key]
        else environment[key] = value

      return before
    }

    const withPathsUnquoted = Effect.acquireRelease(
      Effect.sync(() => setEnvironment(unquotedPaths)),
      before => Effect.sync(() => setEnvironment(before))
    )

    it.effect.each([
      ['with pathspec magic', new TextEncoder().encode(':(note).md'), false, false],
      ['with pathspec magic, reverted', new TextEncoder().encode(':(note).md'), true, false],
      ['that is not UTF-8', Uint8Array.of(0x6e, 0xff, 0x2e, 0x6d, 0x64), false, false],
      ['with an emoji and a tab, unquoted', new TextEncoder().encode('\u{1F600}\tx.md'), false, true]
    ] as const)(
      'has the agent settle a change after the branch replaced the file it added, named %s',
      ([, name, revert, unquoted]) =>
        Effect.gen(function* () {
          if (unquoted) yield* withPathsUnquoted
          const forged = yield* squashThenReplaced(name)
          let started = false

          yield* agentStepExecutor({
            rootDir: forged.rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
          })(applyStep(forged.origin, { revision: forged.revision, head: forged.head, revert }, 'main'))

          expect(started).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect(
      'finds a change already there after the branch moved its file and wrote and removed another at its path',
      () =>
        Effect.gen(function* () {
          const forged = yield* mergedChange('squash')
          yield* forged.git('mv', 'FEATURE.md', 'MOVED.md')
          yield* forged.git('commit', '--quiet', '-m', 'moved')
          yield* forged.commit('FEATURE.md', 'separate\n', 'another file at the old path')
          yield* forged.git('rm', '--quiet', 'FEATURE.md')
          yield* forged.git('commit', '--quiet', '-m', 'the other file goes')
          yield* pushed(forged.git)

          expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head }, 'main')).toMatchObject({
            status: 'completed',
            appliedChange: { status: 'already' }
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('finds a change already there after the branch merged a side branch that removed it, keeping it', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        const { git } = forged
        yield* git('checkout', '--quiet', '-b', 'side')
        yield* git('rm', '--quiet', 'FEATURE.md')
        yield* forged.commit('SIDE.md', 'side\n', 'side removes the file')
        yield* git('checkout', '--quiet', 'main')
        yield* forged.commit('FEATURE.md', 'one\ntwo\nthree\n', 'main builds on it')
        yield* git('merge', '--quiet', '--no-edit', 'side').pipe(Effect.ignore)
        yield* git('add', 'FEATURE.md')
        yield* git('commit', '--quiet', '--no-edit')
        yield* pushed(git)

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head }, 'main')).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    /**
     * A squash on `main` that adds FEATURE.md and a README line; main then edits that line, and `release` merges main.
     * `releaseEdits` has release edit README's top line before the merge, which then conflicts, or after it.
     */
    const releaseMergedMainAfter = (removesFile: boolean, releaseEdits?: 'before' | 'after') =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged

        yield* commit('README.md', 'top\nbottom\n', 'main has a README')
        yield* git('checkout', '--quiet', '-b', 'release')
        yield* commit('RELEASE.md', 'release\n', 'release moves on')

        if (releaseEdits === 'before') yield* commit('README.md', 'top, release\nbottom\n', 'release edits the top')
        yield* git('checkout', '--quiet', '-b', 'feature', 'main')
        yield* commit('FEATURE.md', 'feature\n', 'feature adds a file')
        yield* commit('README.md', 'top\nfeature line\nbottom\n', 'feature notes it')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--squash', 'feature')
        yield* git('commit', '--quiet', '-m', 'Feature, squashed')
        const revision = yield* git('rev-parse', 'HEAD')

        if (removesFile) yield* git('rm', '--quiet', 'FEATURE.md')
        yield* commit('README.md', 'top\nfeature line, edited\nbottom\n', 'main edits the line')
        yield* git('checkout', '--quiet', 'release')

        if (releaseEdits === 'before') {
          yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge main', 'main').pipe(Effect.ignore)
          yield* commit('README.md', 'top, release\nfeature line, edited\nbottom\n', 'Merge main')
        } else yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge main', 'main')

        if (releaseEdits === 'after')
          yield* commit('README.md', 'top, release\nfeature line, edited\nbottom\n', 'release edits the top')

        yield* pushed(git, 'feature', 'release')

        return { ...forged, revision, head: yield* git('rev-parse', 'feature') }
      })

    it.effect('has the agent settle a change a branch merged in with part of it already removed', () =>
      Effect.gen(function* () {
        const forged = yield* releaseMergedMainAfter(true)
        let started = false

        yield* agentStepExecutor({
          rootDir: forged.rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
        })(applyStep(forged.origin, { revision: forged.revision, head: forged.head }))

        expect(started).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['and built on', undefined],
      ['over a conflict of its own and built on', 'before'],
      ['and built on, then edited next to it', 'after']
    ] as const)('finds a change already there that a branch merged in %s', ([, releaseEdits]) =>
      Effect.gen(function* () {
        const forged = yield* releaseMergedMainAfter(false, releaseEdits)

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('finds a change already there that a branch merged in one commit at a time, then built on', () =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged

        yield* git('push', '--quiet', 'origin', 'main:release')
        yield* git('checkout', '--quiet', '-b', 'feature')
        const first = yield* commit('A.md', 'a\n', 'feature adds A')
        yield* commit('B.md', 'b\n', 'feature adds B')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge feature', 'feature')
        const revision = yield* git('rev-parse', 'HEAD')
        yield* git('checkout', '--quiet', '-b', 'release', 'origin/release')
        yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge A', first)
        yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge main', 'main')
        yield* commit('A.md', 'a, edited\n', 'release edits A')
        yield* pushed(git, 'feature', 'release')

        expect(yield* applyOnto(forged, { revision, head: yield* git('rev-parse', 'feature') })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    /**
     * A merge-commit ChangeRequest of h1 (A.md) and h2 (B.md and a NOTES line); `release` picks h1, a branch off the
     * base picks h2, and `release` merges that branch. Before the merge, `removes` has the branch delete B.md and edit
     * the line, `edits` and `renames` have it build on B.md or move it, and `release edits` has `release` build on A.md.
     */
    const partsFromTwoSides = (then?: 'removes' | 'edits' | 'renames' | 'release edits') =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged
        yield* commit('NOTES.md', 'notes\n', 'main has notes')
        yield* git('push', '--quiet', 'origin', 'main:release')
        yield* git('checkout', '--quiet', '-b', 'feature')
        const h1 = yield* commit('A.md', 'a\n', 'feature adds A')
        yield* commit('B.md', 'b\n', 'feature adds B')
        const h2 = yield* commit('NOTES.md', 'notes\nnote b\n', 'feature notes B')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge feature', 'feature')
        const revision = yield* git('rev-parse', 'HEAD')
        yield* git('checkout', '--quiet', '-b', 'release', 'origin/release')
        yield* git('cherry-pick', '-x', h1)
        yield* git('checkout', '--quiet', '-b', 'x', 'origin/release')
        yield* git('cherry-pick', '-x', `${h1}..${h2}`)

        if (then === 'removes') {
          yield* git('rm', '--quiet', 'B.md')
          yield* commit('NOTES.md', 'notes\nnote b, edited\n', 'x drops B')
        }

        if (then === 'edits') yield* commit('B.md', 'b, edited\n', 'x edits B')

        if (then === 'renames') {
          yield* git('mv', 'B.md', 'C.md')
          yield* git('commit', '--quiet', '-m', 'x moves B')
        }

        yield* git('checkout', '--quiet', 'release')

        if (then === 'release edits') yield* commit('A.md', 'a, edited\n', 'release edits A')
        yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge x', 'x')
        yield* pushed(git, 'feature', 'release')

        return { ...forged, revision, head: yield* git('rev-parse', 'feature') }
      })

    it.effect(
      'has the agent settle a change after a merge took its parts from two sides, one of which removed some',
      () =>
        Effect.gen(function* () {
          const forged = yield* partsFromTwoSides('removes')
          let started = false

          yield* agentStepExecutor({
            rootDir: forged.rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
          })(applyStep(forged.origin, { revision: forged.revision, head: forged.head }))

          expect(started).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['', undefined],
      [', one of which built on it', 'edits'],
      [', one of which moved it', 'renames'],
      [', after the target side built on it', 'release edits']
    ] as const)('finds a change already there that a merge took in parts from two sides%s', ([, then]) =>
      Effect.gen(function* () {
        const forged = yield* partsFromTwoSides(then)

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('finds a change already there that a branch merged in over a conflict, taking the change', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash', 'its own\n')
        const { git } = forged
        yield* git('checkout', '--quiet', 'release')
        yield* git('merge', '--quiet', '--no-edit', 'main').pipe(Effect.ignore)
        yield* git('checkout', '--quiet', 'main', '--', 'FEATURE.md')
        yield* git('commit', '--quiet', '--no-edit')
        yield* git('push', '--quiet', 'origin', 'release')

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('applies a submodule again after the branch removed it, with no agent', () =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged
        const pointer = yield* git('rev-parse', 'HEAD')

        yield* git('checkout', '--quiet', '-b', 'feature')
        yield* git('update-index', '--add', '--cacheinfo', `160000,${pointer},sub`)
        yield* git('commit', '--quiet', '-m', 'feature adds a submodule')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--squash', 'feature')
        yield* git('commit', '--quiet', '-m', 'Feature, squashed')
        const revision = yield* git('rev-parse', 'HEAD')
        yield* git('rm', '--quiet', '--cached', 'sub')
        yield* git('commit', '--quiet', '-m', 'main removes the submodule')
        yield* pushed(git, 'feature')

        const result = yield* applyOnto(forged, { revision, head: yield* git('rev-parse', 'feature') }, 'main')

        expect(result).toMatchObject({ status: 'completed', appliedChange: { status: 'applied' } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    /** A squash on `main` that removed a file main added after `release` forked. */
    const removingChange = Effect.gen(function* () {
      const forged = yield* history
      const { git, commit } = forged

      yield* git('push', '--quiet', 'origin', 'main:release')
      const added = yield* commit('OLD.md', 'old\n', 'main adds a file')
      yield* git('checkout', '--quiet', '-b', 'feature')
      yield* commit('OLD.md', 'old, soon gone\n', 'say it goes')
      yield* git('rm', '--quiet', 'OLD.md')
      yield* git('commit', '--quiet', '-m', 'remove the file')
      yield* git('checkout', '--quiet', 'main')
      yield* commit('OTHER.md', 'other\n', 'main moves on')
      yield* git('merge', '--quiet', '--squash', 'feature')
      yield* git('commit', '--quiet', '-m', 'Removed, squashed')
      const revision = yield* pushed(git, 'feature')

      return { ...forged, added, revision, head: yield* git('rev-parse', 'feature') }
    })

    it.effect('finds a removal reverted where its file never was already without it', () =>
      Effect.gen(function* () {
        const forged = yield* removingChange
        const release = (yield* runCommand('git', ['-C', forged.origin, 'rev-parse', 'release'])).trim()

        const result = yield* applyOnto(forged, { revision: forged.revision, head: forged.head, revert: true })

        expect(result).toMatchObject({ status: 'completed', revision: release, appliedChange: { status: 'already' } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['cherry-picked', ['cherry-pick']],
      ['cherry-picked with more in it', ['cherry-pick']],
      ['cherry-picked by name with more in it', ['cherry-pick', '--no-commit']],
      ['squashed with another message', ['cherry-pick', '--no-commit']],
      ['merged from the head', ['merge', '--quiet', '--no-edit']]
    ] as const)('reverts a removal the branch got %s', ([how, backport]) =>
      Effect.gen(function* () {
        const forged = yield* removingChange
        const { git, added, commit } = forged

        yield* git('checkout', '--quiet', '-b', 'backport', 'origin/release')

        if (how === 'merged from the head') yield* git(...backport, 'feature')
        else {
          yield* git('cherry-pick', added)
          yield* git(...backport, forged.revision)
        }

        if (how === 'cherry-picked by name with more in it')
          yield* commit('MORE.md', 'more\n', `backport\n\n(cherry picked from commit ${forged.revision})`)

        if (how === 'cherry-picked with more in it') {
          yield* commit('MORE.md', 'more\n', 'more')
          yield* git('reset', '--quiet', '--soft', 'HEAD^')
          yield* git('commit', '--quiet', '--amend', '--no-edit')
        }

        if (how === 'squashed with another message') yield* git('commit', '--quiet', '-m', 'backport')

        yield* commit('LATER.md', 'later\n', 'release moves on')
        yield* git('push', '--quiet', 'origin', 'backport:release')

        const reverted = yield* applyOnto(forged, { revision: forged.revision, head: forged.head, revert: true })

        if (reverted.status !== 'completed' || reverted.revision === undefined) return yield* Effect.die('not reverted')

        expect(reverted.appliedChange).toMatchObject({ status: 'applied', clean: true })
        expect(yield* fileAt(forged.origin, reverted.revision, 'OLD.md')).toEqual(Exit.succeed('old\n'))
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('reverts the files of a change that the branch got by hand, with nothing that names it', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        const { origin, git, revision, head } = forged

        yield* git('checkout', '--quiet', 'release')
        yield* git('checkout', '--quiet', revision, '--', 'FEATURE.md', 'OTHER.md')
        yield* git('commit', '--quiet', '-m', 'by hand')
        yield* git('push', '--quiet', 'origin', 'release')

        const reverted = yield* applyOnto(forged, { revision, head, revert: true })

        if (reverted.status !== 'completed' || reverted.revision === undefined) return yield* Effect.die('not reverted')

        expect(Exit.isFailure(yield* fileAt(origin, reverted.revision, 'FEATURE.md'))).toBe(true)
        expect(yield* fileAt(origin, reverted.revision, 'OTHER.md')).toEqual(Exit.succeed('only on main\n'))
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('reverts a change Kitman itself backported, and finds it reverted the second time', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('rebase')
        const { origin, git, revision, head } = forged

        const onRelease = (id: string, revert: boolean) =>
          Effect.gen(function* () {
            const done = yield* agentStepExecutor({
              rootDir: forged.rootDir,
              heartbeat: () => Effect.succeed(submitted),
              runAgent: noAgent
            })(
              work(origin, {
                id,
                stepKey: 'apply',
                branch: `kitman/run/${id}`,
                baseRevision: 'origin/release',
                applyChange: { revision, head, revert }
              })
            )

            if (done.status !== 'completed' || done.revision === undefined) return yield* Effect.die('not done')
            yield* git('fetch', '--quiet', 'origin')
            yield* git('push', '--quiet', 'origin', `${done.revision}:release`)

            return done
          })

        yield* onRelease('backport', false)
        const reverted = yield* onRelease('revert', true)

        expect(reverted.appliedChange).toMatchObject({ status: 'applied', clean: true })
        expect(Exit.isFailure(yield* fileAt(origin, reverted.revision ?? '', 'FEATURE.md'))).toBe(true)
        expect((yield* onRelease('again', true)).appliedChange).toEqual({ status: 'already' })
        expect((yield* onRelease('backport-again', false)).appliedChange).toMatchObject({ status: 'applied' })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('reverts nothing of a change the branch never had, though its own files conflict with it', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash', 'release\n')

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head, revert: true })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
        expect(yield* fileAt(forged.origin, yield* runBranch(forged.origin), 'FEATURE.md')).toEqual(
          Exit.succeed('release\n')
        )
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([[undefined], ['FEATURE.md conflict-marker-size=9\n']] as const)(
      "finds conflict markers of the size the branch's attributes give, whatever the change makes of them (%s)",
      ([changed]) =>
        Effect.gen(function* () {
          const forged = yield* history
          const { git, commit } = forged

          yield* commit('.gitattributes', 'FEATURE.md conflict-marker-size=3\n', 'short markers')
          yield* git('checkout', '--quiet', '-b', 'release')
          yield* commit('FEATURE.md', 'release\n', 'release has its own')
          yield* git('checkout', '--quiet', '-b', 'feature', 'main')

          if (changed !== undefined) yield* commit('.gitattributes', changed, 'long markers')

          yield* commit('FEATURE.md', 'one\n', 'feature')
          yield* git('checkout', '--quiet', 'main')
          yield* commit('OTHER.md', 'other\n', 'main moves on')
          yield* git('merge', '--quiet', '--squash', 'feature')
          yield* git('commit', '--quiet', '-m', 'Feature, squashed')
          const revision = yield* pushed(git, 'feature', 'release')
          const notes: (readonly string[] | undefined)[] = []

          const result = yield* agentStepExecutor({
            rootDir: forged.rootDir,
            heartbeat: () => Effect.succeed({ ...submitted, outputMerged: true }),
            runAgent: (_work, _worktree, session) =>
              Effect.sync(() => (notes.push(session.notes), { status: 'finished' as const }))
          })(applyStep(forged.origin, { revision, head: yield* git('rev-parse', 'feature') }))

          expect(notes[0]?.join('\n')).toContain('FEATURE.md: it holds conflict markers')
          expect(result).toMatchObject({
            status: 'failed',
            failureSummary: expect.stringContaining('left conflict markers in FEATURE.md')
          })
          expect(Exit.isFailure(yield* Effect.exit(runBranch(forged.origin)))).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(services))
    )
  })

  it.effect("reports the Run's whole change since its first Step began, with a secret-looking file redacted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      const step = (
        id: string,
        write: (worktree: string) => Effect.Effect<unknown, PlatformError>,
        baseRevision?: string
      ) =>
        agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) => Effect.orDie(write(worktree)).pipe(Effect.as({ status: 'finished' as const }))
        })(
          work(origin, {
            id,
            runBaseRevision: 'origin/main',
            ...(baseRevision === undefined ? undefined : { baseRevision })
          })
        )

      const first = yield* step('attempt-1', worktree =>
        Effect.all([
          fs.makeDirectory(`${worktree}/secrets`),
          fs.writeFileString(`${worktree}/secrets/a.txt`, 'one\n'),
          fs.writeFileString(`${worktree}/.env`, 'TOKEN=hunter2\n')
        ])
      )

      expect(first).toMatchObject({
        status: 'completed',
        boundary: {
          kind: 'change',
          changedPaths: ['.env', 'secrets/a.txt'],
          omittedPaths: 0,
          files: [
            { path: '.env', excerpt: '', redacted: true, truncated: false },
            { path: 'secrets/a.txt', excerpt: expect.stringContaining('+one'), redacted: false, truncated: false }
          ],
          truncated: false
        }
      })

      if (first.status !== 'completed' || first.revision === undefined) return yield* Effect.die('no revision')

      const second = yield* step(
        'attempt-2',
        worktree => fs.remove(`${worktree}/secrets`, { recursive: true }),
        first.revision
      )

      expect(second).toMatchObject({ status: 'completed', boundary: { changedPaths: ['.env'] } })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('fails a Step whose agent finished without submitting its Output', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: false }),
        runAgent: () => Effect.succeed({ status: 'finished' as const })
      })(work(origin))

      expect(outcome).toEqual({ status: 'failed', failureSummary: 'The agent finished without submitting its Output' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('reports a Harness that cannot run, so Kitman holds it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: false }),
        runAgent: () =>
          Effect.succeed({
            status: 'failed' as const,
            summary: 'The Harness did not start.',
            harnessHold: { reason: 'failed_to_start' as const }
          })
      })(work(origin))

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: 'The Harness did not start.',
        harnessHold: { reason: 'failed_to_start' }
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('checks out Steps of one repository at once on a replica that has not cloned it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { repoBinding, ...step } = work(origin)
      const checkouts = runCheckouts(rootDir)

      if (repoBinding === undefined) return yield* new TestFailure({ message: 'The Step has no repository' })

      const worktrees = yield* Effect.forEach(
        ['attempt-1', 'attempt-2', 'attempt-3', 'attempt-4'],
        id => checkouts.checkout({ ...step, id }, repoBinding),
        { concurrency: 'unbounded' }
      )

      for (const worktree of worktrees) expect(yield* fs.readFileString(`${worktree}/README.md`)).toBe('hello\n')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('reaches a repository its clone would reach, and not one that is not there', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { repoBinding } = work(origin)
      const checkouts = runCheckouts(rootDir)

      if (repoBinding === undefined) return yield* new TestFailure({ message: 'The Step has no repository' })

      expect(yield* checkouts.reaches(repoBinding)).toBe(true)
      expect(yield* checkouts.reaches({ ...repoBinding, repositoryUrl: `${origin}-missing` })).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('reconnects for signals after the connection ends in a defect', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const reconnected = yield* Deferred.make<void>()
      let listens = 0

      // SAFETY: a test double; listening reads only these.
      const rpc = {
        settledCheckpoints: Effect.succeed([]),
        forgetCheckpoints: () => Effect.void,
        listen: () =>
          ++listens === 1
            ? Effect.die(new Error('Defect frame'))
            : Effect.andThen(Deferred.succeed(reconnected, undefined), Effect.never)
      } as never

      const listening = yield* Effect.forkChild(
        listenForSignals({
          rpc,
          runnerReplicaId: 'replica-1',
          signals: yield* makeReplicaSignals,
          checkouts: runCheckouts(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })),
          reconnectAfter: '1 millis'
        })
      )

      yield* Deferred.await(reconnected).pipe(Effect.timeout('5 seconds'))
      expect(listens).toBe(2)
      yield* Fiber.interrupt(listening)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('tells the replica it reconnected once the API answers a stream opened again, not while it is offline', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const signals = yield* makeReplicaSignals
      const dropped = yield* Deferred.make<void>()
      const firstListen = yield* Deferred.make<void>()
      const offlineTries = yield* Deferred.make<void>()
      const online = yield* Deferred.make<void>()
      let listens = 0

      // SAFETY: a test double; listening reads only these.
      const rpc = {
        settledCheckpoints: Effect.succeed([]),
        forgetCheckpoints: () => Effect.void,
        listen: (_replicaId: string, onSignal: (signal: RunnerSignal) => Effect.Effect<void>) => {
          listens += 1

          if (listens === 1)
            return Effect.andThen(
              Effect.andThen(onSignal(WorkAvailable.make({})), Deferred.succeed(firstListen, undefined)),
              Effect.andThen(Deferred.await(dropped), Effect.fail(new TestFailure({ message: 'socket closed' })))
            )

          if (listens <= 4)
            return Effect.andThen(
              listens === 4 ? Deferred.succeed(offlineTries, undefined) : Effect.void,
              Effect.fail(new TestFailure({ message: 'connection refused' }))
            )

          return Effect.andThen(Deferred.await(online), Effect.andThen(onSignal(WorkAvailable.make({})), Effect.never))
        }
      } as never

      const reconnect = yield* Effect.forkChild(signals.nextReconnect)

      const listening = yield* Effect.forkChild(
        listenForSignals({
          rpc,
          runnerReplicaId: 'replica-1',
          signals,
          checkouts: runCheckouts(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })),
          reconnectAfter: '1 millis'
        })
      )

      yield* Deferred.await(firstListen).pipe(Effect.timeout('5 seconds'))
      expect(reconnect.pollUnsafe()).toBeUndefined()

      yield* Deferred.succeed(dropped, undefined)
      yield* Deferred.await(offlineTries).pipe(Effect.timeout('5 seconds'))
      expect(reconnect.pollUnsafe()).toBeUndefined()

      yield* Deferred.succeed(online, undefined)
      yield* Fiber.join(reconnect).pipe(Effect.timeout('5 seconds'))
      yield* Fiber.interrupt(listening)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live("hears a requested update while a settled Run's checkouts are still being dropped", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<{ version: string; now: boolean; requested: boolean }>()

      // SAFETY: test doubles; listening reads only these.
      const checkouts = {
        held: Effect.succeed(['run-1']),
        drop: () => Effect.never
      } as never

      // SAFETY: a test double; listening reads only these.
      const rpc = {
        settledRuns: () => Effect.succeed(['run-1']),
        settledCheckpoints: Effect.succeed([]),
        forgetCheckpoints: () => Effect.void,
        listen: (_: string, onSignal: (signal: RunnerSignal) => Effect.Effect<void>) =>
          Effect.andThen(
            Effect.andThen(
              onSignal(RunSettled.make({ runId: 'run-2' })),
              onSignal(UpdateAvailable.make({ version: '2.0.0', requested: true }))
            ),
            Effect.never
          )
      } as never

      const listening = yield* Effect.forkChild(
        listenForSignals({
          rpc,
          runnerReplicaId: 'replica-1',
          signals: yield* makeReplicaSignals,
          checkouts,
          reconnectAfter: '1 millis',
          update: (version, options) => Deferred.succeed(offered, { version, ...options }).pipe(Effect.asVoid)
        })
      )

      expect(yield* Deferred.await(offered).pipe(Effect.timeout('5 seconds'))).toEqual({
        version: '2.0.0',
        now: false,
        requested: true
      })
      yield* Fiber.interrupt(listening)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('sweeps orphaned terminal workspaces periodically and retains failed workspaces within TTL', () =>
    Effect.gen(function* () {
      const dropped: string[] = []
      const done = yield* Deferred.make<void>()
      let sweeps = 0

      // SAFETY: test double; listening reads only held/drop.
      const checkouts = {
        held: Effect.sync(() => ['run-failed', 'run-orphan'].filter(id => !dropped.includes(id))),
        drop: (runId: string) =>
          Effect.sync(() => {
            dropped.push(runId)
          }).pipe(
            Effect.andThen(runId === 'run-orphan' ? Deferred.succeed(done, undefined).pipe(Effect.asVoid) : Effect.void)
          )
      } as never

      // SAFETY: test double; listening reads only these.
      const rpc = {
        settledRuns: () => Effect.succeed([]),
        settledRunStates: () =>
          Effect.gen(function* () {
            sweeps += 1
            const fresh = toIso(yield* Clock.currentTimeMillis)

            return sweeps === 1
              ? [{ runId: 'run-failed', status: 'failed' as const, settledAt: fresh }]
              : [
                  { runId: 'run-failed', status: 'failed' as const, settledAt: fresh },
                  { runId: 'run-orphan', status: 'completed' as const, settledAt: fresh }
                ]
          }),
        settledCheckpoints: Effect.succeed([]),
        forgetCheckpoints: () => Effect.void,
        listen: () => Effect.never
      } as never

      const listening = yield* Effect.forkChild(
        listenForSignals({
          rpc,
          runnerReplicaId: 'replica-1',
          signals: yield* makeReplicaSignals,
          checkouts,
          reconnectAfter: '1 second',
          failedWorkspaceRetentionHours: () => 24,
          sweepEvery: '20 millis'
        })
      )

      yield* Deferred.await(done).pipe(Effect.timeout('5 seconds'))
      expect(dropped).toEqual(['run-orphan'])
      yield* Fiber.interrupt(listening)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect("reuses its clone where git config rewrites the repository's URL", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { repoBinding, ...step } = work(origin)

      if (repoBinding === undefined) return yield* new TestFailure({ message: 'The Step has no repository' })

      const url = repositoryUrl(repoBinding)
      const clone = repositoryClone(rootDir, repoBinding.id)
      // The repository is reached by another name, as a developer's global SSH rewrite of an HTTPS URL does.
      const alias = `${rootDir}/alias.git`
      yield* fs.symlink(url, alias)
      yield* fs.makeDirectory(`${rootDir}/repos`, { recursive: true })
      yield* runCommand('git', ['clone', '--no-checkout', url, clone])
      yield* runCommand('git', ['-C', clone, 'config', `url.${alias}.insteadOf`, url])

      const worktree = yield* runCheckouts(rootDir).checkout({ ...step, id: 'attempt-1' }, repoBinding)

      expect(yield* fs.readFileString(`${worktree}/README.md`)).toBe('hello\n')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('removes a settled Run’s checkouts', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: () => Effect.succeed({ status: 'finished' as const })
      })(work(origin, { checkout: 'read' }))

      const checkouts = runCheckouts(rootDir)

      expect(yield* checkouts.held).toEqual(['run-1'])
      yield* checkouts.drop('run-1')
      expect(yield* checkouts.held).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('keeps a no-checkout Step’s directory while it runs past its Run settling, and removes it after', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const checkouts = runCheckouts(rootDir)
      let workedIn = ''

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: true }),
        runAgent: (_work, directory) =>
          Effect.gen(function* () {
            workedIn = directory
            yield* checkouts.drop('run-1')
            expect(yield* fs.exists(directory)).toBe(true)

            return { status: 'finished' as const }
          }).pipe(Effect.provide(services))
      })(work(origin, { checkout: 'none' }))

      expect(outcome).toEqual({ status: 'completed' })
      expect(yield* fs.exists(workedIn)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect("keeps a live attempt's worktree when cleanup with no retention drops its Run's failed attempt", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const checkouts = runCheckouts(rootDir)

      const retention = workspaceRetention({
        drop: runId => checkouts.drop(runId).pipe(Effect.provide(services))
      })

      const secondRunning = yield* Deferred.make<string>()
      const firstCleanedUp = yield* Deferred.make<void>()

      const executor = agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (unit, worktree) =>
          unit.id === 'attempt-1'
            ? Effect.as(Deferred.await(secondRunning), { status: 'failed' as const, summary: 'Not logged in.' })
            : Effect.gen(function* () {
                yield* Deferred.succeed(secondRunning, worktree)
                yield* Deferred.await(firstCleanedUp)
                expect(yield* fs.readFileString(`${worktree}/README.md`)).toBe('hello\n')

                return { status: 'finished' as const }
              }).pipe(Effect.provide(services))
      })

      const first = work(origin, { checkout: 'read' })

      const second = work(origin, {
        checkout: 'read',
        id: 'attempt-2',
        attempt: 2,
        brief: { ...first.brief, stepAttemptId: 'attempt-2' }
      })

      const running = yield* Effect.forkChild(executor(second))

      expect((yield* executor(first)).status).toBe('failed')

      const now = yield* Clock.currentTimeMillis

      yield* retention.reconcile({
        held: yield* checkouts.held,
        settled: [{ runId: 'run-1', status: 'failed', settledAt: toIso(now) }],
        retentionHours: 0,
        now
      })

      expect(yield* fs.exists(`${rootDir}/runs/run-1/attempt-1`)).toBe(false)
      expect(yield* fs.exists(yield* Deferred.await(secondRunning))).toBe(true)
      yield* Deferred.succeed(firstCleanedUp, undefined)
      expect(yield* Fiber.join(running)).toEqual({ status: 'completed' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  /** Checkpoints kept as Kitman keeps them, with the agent's SessionUpdates as a queue. */
  const kitman = Effect.gen(function* () {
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

  /** A Kitman whose `checkpointed` waits for the checkpoint to end, saved or not. */
  const quietKitman = Effect.gen(function* () {
    const updates = yield* Queue.unbounded<void>()
    const saved: StepCheckpointValue[] = []
    let waiting = 0

    const checkpoints: StepCheckpoints = {
      resume: () => Effect.undefined,
      save: (_work, checkpoint) => Effect.sync(() => void saved.push(checkpoint)),
      sessionUpdated: () =>
        Effect.andThen(
          Effect.sync(() => waiting++),
          Queue.take(updates)
        )
    }

    const until = (done: () => boolean) =>
      Effect.sync(done).pipe(Effect.repeat({ until: Boolean, schedule: Schedule.spaced('10 millis') }))

    // The loop asks for the next SessionUpdate once the checkpoint has ended.
    const checkpointed = Effect.gen(function* () {
      yield* until(() => waiting > 0)
      const before = waiting
      yield* Queue.offer(updates, undefined)
      yield* until(() => waiting > before)
    })

    const found: (string | undefined)[] = []
    let packs = 0

    const sessionFiles: SessionFiles = {
      find: (adapter, place, rolloutDirectories) =>
        Effect.tap(findSession(adapter, place, rolloutDirectories), file =>
          Effect.sync(() => void found.push(file?.id))
        ),
      pack: file =>
        Effect.andThen(
          Effect.sync(() => packs++),
          packStampedSession(file)
        ),
      conversation: packConversation
    }

    return { checkpoints, saved, checkpointed, sessionFiles, found, packs: () => packs }
  })

  const claudeProject = (home: string, worktree: string) =>
    `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`

  it.live('continues a retried attempt on another replica in the same session, from the checkpointed workspace', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const replica = (name: string) => fs.makeTempDirectoryScoped({ prefix: `kitman-replica-${name}-` })

      const [rootA, homeA, rootB, homeB] = yield* Effect.all([
        replica('a'),
        replica('a-home'),
        replica('b'),
        replica('b-home')
      ])

      const claude = { harness: 'claude' }
      let firstSession = ''

      // The fake Harness writes its transcript where claude does, under the id it was started with.
      const lost = yield* agentStepExecutor({
        rootDir: rootA,
        home: homeA,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            firstSession = session.id
            yield* fs.makeDirectory(claudeProject(homeA, worktree), { recursive: true })
            yield* fs.writeFileString(`${claudeProject(homeA, worktree)}/${session.id}.jsonl`, '{"turn":1}\n')
            yield* fs.writeFileString(`${worktree}/PLAN.md`, 'part 1\n')
            yield* sessionUpdate

            return { status: 'failed' as const, summary: 'The machine died' }
          })
      })(work(origin, { brief: { ...work(origin).brief, ...claude } }))

      expect(lost).toMatchObject({ status: 'failed' })
      expect(saved.at(-1)).toMatchObject({
        ref: 'refs/kitman/checkpoints/run-1/attempt-1',
        session: { harness: 'claude', id: firstSession, name: `${firstSession}.jsonl` }
      })
      expect(
        (yield* runCommand('git', ['-C', origin, 'rev-parse', 'refs/kitman/checkpoints/run-1/attempt-1'])).trim()
      ).toBe(saved.at(-1)?.revision)
      expect(yield* runCommand('git', ['-C', origin, 'branch', '--list'])).not.toContain('checkpoint')

      const continued: string[] = []

      const retried = yield* agentStepExecutor({
        rootDir: rootB,
        home: homeB,
        checkpoints,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            expect(session).toMatchObject({ id: firstSession, workspaceRestored: true })
            continued.push(
              yield* fs.readFileString(session.transcript ?? ''),
              yield* fs.readFileString(`${worktree}/PLAN.md`)
            )
            yield* fs.writeFileString(`${worktree}/PLAN.md`, 'part 1\npart 2\n')

            return { status: 'finished' as const }
          })
      })(work(origin, { id: 'attempt-2', attempt: 2, brief: { ...work(origin).brief, ...claude } }))

      expect(continued).toEqual(['{"turn":1}\n', 'part 1\n'])
      expect(retried).toMatchObject({ status: 'completed' })
      expect(yield* runCommand('git', ['-C', origin, 'show', 'refs/heads/kitman/run/run-1:PLAN.md'])).toBe(
        'part 1\npart 2\n'
      )
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps what a failed write Step left for its retry, never on the Run branch', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { checkpoints, saved } = yield* kitman
      const git = (...args: string[]) => runCommand('git', ['-C', origin, ...args])

      // Another attempt, holding the lease now, has pushed the branch.
      const accepted = (yield* git('rev-parse', 'HEAD')).trim()
      yield* git('update-ref', 'refs/heads/kitman/run/run-1', accepted)

      const failed = yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree) =>
          fs
            .writeFileString(`${worktree}/HALF.md`, 'half done\n')
            .pipe(Effect.as({ status: 'failed' as const, summary: 'The agent crashed' }))
      })(work(origin))

      expect(failed).toEqual({ status: 'failed', failureSummary: 'The agent crashed' })
      expect((yield* git('rev-parse', 'refs/heads/kitman/run/run-1')).trim()).toBe(accepted)
      expect(saved.at(-1)).toMatchObject({ ref: 'refs/kitman/checkpoints/run-1/attempt-1' })

      const resumed: string[] = []

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.as(
            Effect.map(fs.readFileString(`${worktree}/HALF.md`), text => void resumed.push(text)),
            { status: 'finished' as const }
          )
      })(work(origin, { id: 'attempt-2', attempt: 2 }))

      expect(resumed).toEqual(['half done\n'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('leaves no checkpoint ref on the forge that Kitman did not record', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const updates = yield* Queue.unbounded<void>()
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      const saved: StepCheckpointValue[] = []
      const refused: StepCheckpointValue[] = []
      // The first save is refused, the second recorded, the third refused, as when the Step completes meanwhile.
      const accepts = [false, true, false]

      const checkpoints: StepCheckpoints = {
        resume: () => Effect.undefined,
        save: (_work, checkpoint) =>
          accepts[saved.length + refused.length]
            ? Effect.sync(() => void saved.push(checkpoint))
            : Effect.andThen(
                Effect.sync(() => void refused.push(checkpoint)),
                Effect.fail(new TestFailure({ message: 'Orchestration lease does not match' }))
              ),
        sessionUpdated: () => Queue.take(updates)
      }

      const atOrigin = Effect.map(
        Effect.exit(runCommand('git', ['-C', origin, 'rev-parse', '--verify', '--quiet', ref])),
        exit => (Exit.isSuccess(exit) ? exit.value.trim() : undefined)
      )

      const checkpointAfter = (path: string, expected: number) =>
        Effect.gen(function* () {
          yield* Queue.offer(updates, undefined)
          yield* Effect.sync(() => saved.length + refused.length).pipe(
            Effect.repeat({ until: count => count >= expected, schedule: Schedule.spaced('20 millis') })
          )
          // A refused save puts the ref back before the checkpoint ends; under load that can take a while.
          const recorded = saved[0]?.revision

          return {
            path,
            atOrigin: yield* atOrigin.pipe(
              Effect.repeat({ until: ref => ref === recorded, schedule: Schedule.spaced('20 millis') }),
              Effect.timeout('5 seconds'),
              Effect.catch(() => atOrigin)
            )
          }
        })

      const seen: { readonly path: string; readonly atOrigin: string | undefined }[] = []
      let done = false

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: done }),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            for (const [index, path] of ['ONE.md', 'TWO.md', 'THREE.md'].entries()) {
              yield* fs.writeFileString(`${worktree}/${path}`, `${path}\n`)
              seen.push(yield* checkpointAfter(path, index + 1).pipe(Effect.provide(services)))
            }

            done = true

            return { status: 'finished' as const }
          })
      })(work(origin))

      expect(refused).toHaveLength(2)
      expect(seen).toEqual([
        { path: 'ONE.md', atOrigin: undefined },
        { path: 'TWO.md', atOrigin: saved[0]?.revision },
        { path: 'THREE.md', atOrigin: saved[0]?.revision }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('records the checkpoint under way when the agent finishes, so its ref is one Kitman knows of', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const updates = yield* Queue.unbounded<void>()
      const saving = yield* Deferred.make<void>()
      const saved: StepCheckpointValue[] = []

      const checkpoints: StepCheckpoints = {
        resume: () => Effect.undefined,
        // The agent finishes while Kitman is still recording the checkpoint.
        save: (_work, checkpoint) =>
          Deferred.succeed(saving, undefined).pipe(
            Effect.andThen(Effect.sleep('200 millis')),
            Effect.andThen(Effect.sync(() => void saved.push(checkpoint)))
          ),
        sessionUpdated: () => Queue.take(updates)
      }

      let done = false

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: done }),
        runAgent: (_work, worktree) =>
          fs
            .writeFileString(`${worktree}/NOTES.md`, 'notes\n')
            .pipe(
              Effect.andThen(Queue.offer(updates, undefined)),
              Effect.andThen(Deferred.await(saving)),
              Effect.andThen(Effect.sync(() => (done = true))),
              Effect.as({ status: 'finished' as const })
            )
      })(work(origin))

      const atOrigin = yield* runCommand('git', [
        '-C',
        origin,
        'rev-parse',
        '--verify',
        '--quiet',
        'refs/kitman/checkpoints/run-1/attempt-1'
      ])

      expect(saved.map(checkpoint => checkpoint.revision)).toEqual([atOrigin.trim()])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('stops checkpointing once Kitman refuses a checkpoint for a lease the replica lost', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const updates = yield* Queue.unbounded<void>()
      let saves = 0

      const checkpoints: StepCheckpoints = {
        resume: () => Effect.undefined,
        save: () =>
          Effect.andThen(
            Effect.sync(() => void (saves += 1)),
            Effect.fail(new LeaseFault({ message: 'Orchestration lease does not match', code: 'stale_lease' }))
          ),
        sessionUpdated: () => Queue.take(updates)
      }

      let done = false

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: done }),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            for (const path of ['ONE.md', 'TWO.md']) {
              yield* fs.writeFileString(`${worktree}/${path}`, `${path}\n`)
              yield* Queue.offer(updates, undefined)
              yield* Effect.sleep('300 millis')
            }

            done = true

            return { status: 'finished' as const }
          })
      })(work(origin))

      expect(saves).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('continues from the workspace checkpoint alone with a Harness that has no resume form', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const rootA = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-a-' })
      const rootB = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-b-' })

      yield* agentStepExecutor({
        rootDir: rootA,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree) =>
          Effect.andThen(fs.writeFileString(`${worktree}/PLAN.md`, 'part 1\n'), sessionUpdate).pipe(
            Effect.as({ status: 'failed' as const, summary: 'The machine died' })
          )
      })(work(origin))

      expect(saved.at(-1)?.session).toBeUndefined()

      const started: unknown[] = []

      yield* agentStepExecutor({
        rootDir: rootB,
        checkpoints,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree, session) =>
          fs.readFileString(`${worktree}/PLAN.md`).pipe(
            Effect.map(plan =>
              started.push({ plan, transcript: session.transcript, restored: session.workspaceRestored })
            ),
            Effect.as({ status: 'finished' as const })
          )
      })(work(origin, { id: 'attempt-2', attempt: 2 }))

      expect(started).toEqual([{ plan: 'part 1\n', transcript: undefined, restored: true }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('resumes a retried Antigravity Step from the conversation its stopped Harness left', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const conversation = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'
      const antigravity = { brief: { ...work(origin).brief, harness: 'antigravity' } }
      const cli = (home: string | undefined) => `${home}/.gemini/antigravity-cli`
      const logs = (home: string | undefined) => `${cli(home)}/brain/${conversation}/.system_generated/logs`
      const database = (home: string | undefined) => `${cli(home)}/conversations/${conversation}.db`
      let namesWhileRunning: (string | undefined)[] = []

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        harnessRunning: () => Effect.succeed(false),
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(logs(session.configDir), { recursive: true })
            yield* fs.makeDirectory(`${cli(session.configDir)}/conversations`, { recursive: true })
            yield* fs.writeFileString(`${logs(session.configDir)}/transcript_full.jsonl`, '{"step_index":0}\n')
            yield* fs.writeFileString(database(session.configDir), 'the conversation')
            yield* fs.writeFileString(`${worktree}/PLAN.md`, 'part 1\n')
            yield* sessionUpdate
            namesWhileRunning = saved.map(point => point.session?.name)
            yield* fs.writeFileString(`${database(session.configDir)}-wal`, 'its last steps')

            return { status: 'failed' as const, summary: 'The model was unavailable' }
          })
      })(work(origin, antigravity))

      expect(namesWhileRunning).toEqual([undefined])
      expect(saved.at(-1)?.session).toMatchObject({
        harness: 'antigravity',
        id: conversation,
        name: conversationSessionName
      })

      const resumed: unknown[] = []

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        harnessRunning: () => Effect.succeed(false),
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            resumed.push({
              id: session.id,
              transcript: session.transcript?.replace(session.configDir ?? '', ''),
              database: yield* fs.readFileString(database(session.configDir)),
              wal: yield* fs.readFileString(`${database(session.configDir)}-wal`)
            })
            yield* fs.writeFileString(`${worktree}/PLAN.md`, 'part 2\n')
            yield* sessionUpdate
            namesWhileRunning = saved.map(point => point.session?.name)

            return { status: 'failed' as const, summary: 'The model was unavailable again' }
          })
      })(work(origin, { ...antigravity, id: 'attempt-2', attempt: 2 }))

      expect(namesWhileRunning.at(-1)).toBe(conversationSessionName)

      expect(resumed).toEqual([
        {
          id: conversation,
          transcript: `/.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs/transcript_full.jsonl`,
          database: 'the conversation',
          wal: 'its last steps'
        }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps the conversation kept before when a process of the failed attempt outlived it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const conversation = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'
      const antigravity = { brief: { ...work(origin).brief, harness: 'antigravity' } }
      const cli = (home: string | undefined) => `${home}/.gemini/antigravity-cli`
      const logs = (home: string | undefined) => `${cli(home)}/brain/${conversation}/.system_generated/logs`
      const database = (home: string | undefined) => `${cli(home)}/conversations/${conversation}.db`

      const attempt = (number: number, harnessRunning: boolean | undefined, written: string) =>
        agentStepExecutor({
          rootDir,
          checkpoints,
          ...(harnessRunning === undefined ? undefined : { harnessRunning: () => Effect.succeed(harnessRunning) }),
          heartbeat: () => Effect.succeed({ settled: false }),
          runAgent: (_work, _worktree, session) =>
            Effect.gen(function* () {
              const resumed = yield* fs.readFileString(database(session.configDir)).pipe(Effect.option)
              yield* fs.makeDirectory(logs(session.configDir), { recursive: true })
              yield* fs.makeDirectory(`${cli(session.configDir)}/conversations`, { recursive: true })
              yield* fs.writeFileString(
                `${logs(session.configDir)}/transcript_full.jsonl`,
                `{"step_index":${number}}\n`
              )
              yield* fs.writeFileString(database(session.configDir), written)
              databases.push(Option.getOrUndefined(resumed))

              return { status: 'failed' as const, summary: 'The model was unavailable' }
            })
        })(work(origin, { ...antigravity, id: `attempt-${number}`, attempt: number }))

      const databases: (string | undefined)[] = []

      yield* attempt(1, false, 'kept')
      yield* attempt(2, true, 'written while it ran')
      yield* attempt(3, undefined, 'unconfirmed')
      yield* attempt(4, false, 'kept again')

      expect(databases).toEqual([undefined, 'kept', 'kept', 'kept'])
      expect(saved.at(-1)?.session?.name).toBe(conversationSessionName)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('starts a retried Antigravity Step afresh when its conversation was not stored', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const conversation = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'
      const antigravity = { brief: { ...work(origin).brief, harness: 'antigravity' } }

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        harnessRunning: () => Effect.succeed(false),
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const logs = `${session.configDir}/.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs`
            yield* fs.makeDirectory(logs, { recursive: true })
            yield* fs.writeFileString(`${logs}/transcript_full.jsonl`, '{"step_index":0}\n')
            yield* fs.writeFileString(`${worktree}/PLAN.md`, 'part 1\n')

            return { status: 'failed' as const, summary: 'The model was unavailable' }
          })
      })(work(origin, antigravity))

      expect(saved.at(-1)?.session).toBeUndefined()

      const started: unknown[] = []

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            started.push({
              fresh: session.id !== conversation,
              transcript: session.transcript,
              plan: yield* fs.readFileString(`${worktree}/PLAN.md`),
              brain: yield* fs.exists(`${session.configDir}/.gemini/antigravity-cli/brain/${conversation}`)
            })

            return { status: 'finished' as const }
          })
      })(work(origin, { ...antigravity, id: 'attempt-2', attempt: 2 }))

      expect(started).toEqual([{ fresh: true, transcript: undefined, plan: 'part 1\n', brain: false }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps a pi session from its agent directory for the retry, once the failed Harness has stopped', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const line = '{"type":"session"}\n'
      const name = (id: string) => `2026-10-25T10-00-00-000Z_${id}.jsonl`
      const project = (worktree: string) => `--${worktree.slice(1).replaceAll('/', '-')}--`

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/agent/sessions/${project(worktree)}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(`${directory}/${name(session.id)}`, line)

            return { status: 'failed' as const, summary: 'The machine died' }
          })
      })(work(origin))

      const resumed: (string | undefined)[] = []

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, _worktree, session) =>
          Effect.gen(function* () {
            resumed.push(session.transcript?.replace(session.configDir ?? '', ''))
            expect(yield* fs.readFileString(session.transcript ?? '')).toBe(line)

            return { status: 'finished' as const }
          })
      })(work(origin, { id: 'attempt-2', attempt: 2 }))

      expect(resumed).toEqual([expect.stringMatching(/^\/agent\/sessions\/--.+--\/.+\.jsonl$/u)])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps a host file out of the checkpoint when a pi agent links it as its session', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const host = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-host-' })
      yield* fs.writeFileString(`${host}/id_ed25519`, 'host secret')

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.symlink(`${host}/id_ed25519`, `${directory}/2026-10-25T10-00-00-000Z_${session.id}.jsonl`)
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'work')

            return { status: 'failed' as const, summary: 'The machine died' }
          })
      })(work(origin))

      expect(saved.at(-1)).toMatchObject({ ref: 'refs/kitman/checkpoints/run-1/attempt-1' })
      expect(saved.at(-1)?.session).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('sends the last session it read with a checkpoint whose session it could not read', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const host = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-host-' })
      yield* fs.writeFileString(`${host}/id_ed25519`, 'host secret')

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
            const file = `${directory}/2026-10-25T10-00-00-000Z_${session.id}.jsonl`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(file, '{"turn":1}\n')
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'first')
            yield* sessionUpdate

            yield* fs.remove(file)
            yield* fs.symlink(`${host}/id_ed25519`, file)
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'second')

            return { status: 'failed' as const, summary: 'The machine died' }
          })
      })(work(origin))

      const [first, last] = [saved.at(0), saved.at(-1)]

      expect(saved.length).toBeGreaterThan(1)
      expect(last?.revision).not.toBe(first?.revision)
      expect(last?.session?.content).toEqual(first?.session?.content)
      const unpacked = yield* (yield* Compression).decompress(last?.session?.content ?? new Uint8Array())

      expect(new TextDecoder().decode(unpacked)).toBe('{"turn":1}\n')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('reads and packs a session file again only once its size, mtime or inode changed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const { checkpoints, saved, checkpointed, sessionFiles, packs: packed } = yield* quietKitman
      const packs: number[] = []

      let done = false

      yield* agentStepExecutor({
        rootDir,
        home,
        checkpoints,
        sessionFiles,
        heartbeat: () => Effect.succeed(done ? submitted : { settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const file = `${claudeProject(home, worktree)}/${session.id}.jsonl`
            const written = 1_796_000_000

            const checkpointNow = Effect.andThen(
              checkpointed,
              Effect.sync(() => void packs.push(packed()))
            )

            yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
            yield* fs.writeFileString(file, '{"turn":1}\n')
            yield* fs.utimes(file, written, written)
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'first')
            yield* checkpointNow

            // Same size, mtime and inode: only the workspace is saved, with the session as it was checkpointed.
            yield* fs.writeFileString(file, '{"turn":2}\n')
            yield* fs.utimes(file, written, written)
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'second')
            yield* checkpointNow

            // An mtime less than a millisecond on.
            yield* fs.utimes(file, written, written + 0.000_000_5)
            yield* checkpointNow
            yield* checkpointNow

            // Another inode with the same bytes, size and mtime: read again, and not saved.
            yield* fs.writeFileString(`${file}.new`, '{"turn":2}\n')
            yield* fs.utimes(`${file}.new`, written, written + 0.000_000_5)
            yield* fs.rename(`${file}.new`, file)
            yield* checkpointNow
            yield* checkpointNow

            yield* fs.writeFileString(file, '{"turn":3}\n', { flag: 'a' })
            yield* checkpointNow

            // Moved to another project directory, it is not re-packed.
            yield* fs.makeDirectory(`${home}/.claude/projects/elsewhere`)
            yield* fs.rename(file, `${home}/.claude/projects/elsewhere/${session.id}.jsonl`)
            yield* checkpointNow

            done = true

            return { status: 'finished' as const }
          })
      })(work(origin, { brief: { ...work(origin).brief, harness: 'claude' } }))

      const compression = yield* Compression

      const sessions = yield* Effect.forEach(saved, checkpoint =>
        Effect.map(compression.decompress(checkpoint.session?.content ?? new Uint8Array()), unpacked =>
          new TextDecoder().decode(unpacked)
        )
      )

      expect(packs).toEqual([1, 1, 2, 2, 3, 3, 4, 4])

      expect(sessions.slice(0, 4)).toEqual(['{"turn":1}\n', '{"turn":1}\n', '{"turn":2}\n', '{"turn":2}\n{"turn":3}\n'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('finds a fresh Codex rollout by its worktree, reading an unchanged one again for neither', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const { checkpoints, checkpointed, sessionFiles, found, packs } = yield* quietKitman
      const first = '01a1c17c-3ee0-7e53-af83-d64fb82b0ee2'
      const newer = '01a1c17c-3ee0-7e53-af83-d64fb82b0ee3'
      const written = 1_796_000_000
      const seen: number[] = []

      let done = false

      yield* agentStepExecutor({
        rootDir,
        home,
        checkpoints,
        sessionFiles,
        heartbeat: () => Effect.succeed(done ? submitted : { settled: false }),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            const directory = `${home}/.codex/sessions/2026/11/09`
            const rollout = `${directory}/rollout-2026-11-09T10-00-00-${first}.jsonl`
            const startedIn = (cwd: string) => `${encodeJsonStringSync({ type: 'session_meta', payload: { cwd } })}\n`

            const checkpointNow = Effect.andThen(
              checkpointed,
              Effect.sync(() => void seen.push(packs()))
            )

            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(rollout, startedIn(worktree))
            yield* fs.utimes(rollout, written, written)
            yield* checkpointNow

            // Read again, it would name another worktree.
            yield* fs.writeFileString(rollout, startedIn(`${worktree.slice(0, -1)}#`))
            yield* fs.utimes(rollout, written, written)
            yield* checkpointNow

            yield* fs.rename(rollout, `${directory}/rollout-2026-11-09T09-00-00-${first}.jsonl`)
            yield* checkpointNow

            yield* fs.writeFileString(`${directory}/rollout-2026-11-09T11-00-00-${newer}.jsonl`, startedIn(worktree))
            yield* checkpointNow

            done = true

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'codex', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(found.slice(0, 4)).toEqual([first, first, first, newer])
      expect(seen).toEqual([1, 1, 1, 2])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'parks a Step whose agent waits on a Question: it stops the agent, keeps its session and gives the slot back',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const { checkpoints, saved } = yield* kitman
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const lines: string[] = []
        let stopped = false

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
          transcripts: (_work, entries) =>
            Effect.sync(() => void lines.push(...entries.map(entry => encodeJsonStringSync(entry.event)))),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
              yield* fs.writeFileString(`${claudeProject(home, worktree)}/${session.id}.jsonl`, `${askCall}\n`)

              return yield* Effect.never
            }).pipe(Effect.onInterrupt(() => Effect.sync(() => void (stopped = true))))
        })(work(origin, { brief: { ...work(origin).brief, harness: 'claude' } }))

        expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
        expect(stopped).toBe(true)
        expect(saved.at(-1)?.session?.harness).toBe('claude')
        expect(lines.at(-1)).toContain('parked')
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  const quietAgent =
    (fs: FileSystem.FileSystem, home: string, keepWriting: boolean) =>
    (_work: AgentStepWorkUnit, worktree: string, session: StepSession) =>
      Effect.gen(function* () {
        const file = `${claudeProject(home, worktree)}/${session.id}.jsonl`

        yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
        yield* fs.writeFileString(file, '{"turn":1}\n')

        if (!keepWriting) return yield* Effect.never

        for (let turn = 2; turn < 8; turn++) {
          yield* Effect.sleep('500 millis')
          yield* fs.writeFileString(
            file,
            `${encodeJsonStringSync({ type: 'assistant', message: { content: [{ type: 'text', text: `Turn ${turn}` }] } })}\n`,
            { flag: 'a' }
          )
        }

        return { status: 'finished' as const }
      }).pipe(Effect.orDie)

  const claudeBrief = {
    checkout: 'none',
    brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
  } as const

  it.effect('relays what the agent writes to its session every 2 seconds', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { checkpoints } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const written = yield* Deferred.make<void>()
      const relayed = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const turns: string[] = []

      const running = yield* Effect.forkChild(
        agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          heartbeat: () => Effect.succeed(submitted),
          transcripts: (_work, entries) =>
            Effect.gen(function* () {
              const said = entries
                .map(entry => encodeJsonStringSync(entry.event))
                .filter(line => line.includes('Turn 1'))

              if (said.length === 0) return
              turns.push(...said)
              yield* Deferred.succeed(relayed, undefined)
            }),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
              yield* fs.writeFileString(
                `${claudeProject(home, worktree)}/${session.id}.jsonl`,
                `${encodeJsonStringSync({ type: 'assistant', message: { content: [{ type: 'text', text: 'Turn 1' }] } })}\n`
              )
              yield* Deferred.succeed(written, undefined)
              yield* Deferred.await(finish)

              return { status: 'finished' as const }
            }).pipe(Effect.orDie)
        })(work('unused', claudeBrief))
      )

      yield* Deferred.await(written)
      yield* TestClock.adjust('1999 millis')
      yield* TestClock.withLive(Effect.sleep('200 millis'))
      expect(turns).toEqual([])

      yield* TestClock.adjust('1 millis')
      yield* TestClock.withLive(Deferred.await(relayed).pipe(Effect.timeout('5 seconds')))
      expect(turns).toHaveLength(1)

      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(running)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'parks an agent gone quiet for the stall limit on a Question only a subagent asked',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { checkpoints } = yield* kitman
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          stallAfter: '500 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
          transcripts: () => Effect.void,
          runAgent: quietAgent(fs, home, false)
        })(work('unused', claudeBrief))

        expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'leaves running a subagent that keeps writing beside a Question another subagent asked',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { checkpoints } = yield* kitman
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          stallAfter: '3 seconds',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const project = claudeProject(home, worktree)
              yield* fs.makeDirectory(`${project}/${session.id}/subagents`, { recursive: true })
              yield* fs.writeFileString(`${project}/${session.id}.jsonl`, '{"turn":1}\n')

              for (let turn = 0; turn < 24; turn++) {
                yield* Effect.sleep('300 millis')
                yield* fs.writeFileString(`${project}/${session.id}/subagents/agent-a.jsonl`, '{}\n', { flag: 'a' })
              }

              return { status: 'finished' as const }
            }).pipe(Effect.orDie)
        })(work('unused', claudeBrief))

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'gives an agent the stall limit again from the answer to a Question that outlasted it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        let questionOpen = true

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          stallAfter: '300 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: () =>
            Effect.gen(function* () {
              yield* Effect.sleep('1500 millis')
              questionOpen = false
              yield* Effect.sleep('150 millis')

              return { status: 'finished' as const }
            })
        })(work('unused', claudeBrief))

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'does not take a failed heartbeat for a closed Question',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        let beats = 0

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          stallAfter: '300 millis',
          heartbeat: () =>
            ++beats === 3
              ? Effect.fail(new TestFailure({ message: 'Kitman is away' }))
              : Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: () => Effect.as(Effect.sleep('1500 millis'), { status: 'finished' as const })
        })(work('unused', claudeBrief))

        expect(beats).toBeGreaterThan(3)
        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'leaves running an agent that keeps working while a Question is open',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { checkpoints } = yield* kitman
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          parkCheckEvery: '1500 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: quietAgent(fs, home, true)
        })(work('unused', claudeBrief))

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  const openCodeBrief = {
    checkout: 'none',
    brief: { stepAttemptId: 'attempt-1', harness: 'opencode', prompt: 'Draft it', outputSchema: { type: 'object' } }
  } as const

  /** An agent whose OpenCode 2.x session holds one running call, and which says nothing more for `runs`. */
  const inOpenCodeCall =
    (home: string, call: { readonly name: string; readonly input: JsonObject }, runs?: Duration.Input) =>
    (_work: AgentStepWorkUnit, worktree: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true })
        const now = yield* Clock.currentTimeMillis
        const db = new DatabaseSync(`${home}/.local/share/opencode/opencode.db`)
        db.exec(
          'create table session_v2 (id text primary key, parent_id text, directory text, time_created integer);' +
            'create table session_message (id text primary key, session_id text, type text, seq integer, time_updated integer, data text)'
        )
        db.prepare('insert into session_v2 values (?, ?, ?, ?)').run('ses_1', null, worktree, now)
        db.prepare('insert into session_message values (?, ?, ?, ?, ?, ?)').run(
          'msg_1',
          'ses_1',
          'assistant',
          1,
          now,
          encodeJsonStringSync({
            time: { created: now },
            content: [
              {
                type: 'tool',
                id: 'call_1',
                name: call.name,
                state: { status: 'running', input: call.input, metadata: {} }
              }
            ]
          })
        )
        db.close()

        if (runs === undefined) return yield* Effect.never
        yield* Effect.sleep(runs)

        return { status: 'finished' as const }
      }).pipe(Effect.orDie, Effect.provide(services))

  const runningScript = (home: string, code: string, runs?: Duration.Input) =>
    inOpenCodeCall(home, { name: 'execute', input: { code } }, runs)

  const stepDirectories = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return {
      rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
      home: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
    }
  })

  it.live.each([
    ['calls ask directly', 'await tools.kitman.ask({ prompt: "Which?" })'],
    ['calls ask through a renamed variable', 'const { ask: put } = tools.kitman; await put({ prompt: "Which?" })'],
    ['calls ask by a computed name', 'await tools["kit" + "man"][["a", "sk"].join("")]({ prompt: "Which?" })'],
    ['calls submit_output, refused twice', 'await tools.kitman.submit_output({ output: {} })']
  ] as const)(
    'parks an OpenCode Step on its open Question while its script %s',
    ([, code]) =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
          transcripts: () => Effect.void,
          runAgent: runningScript(directories.home, code)
        })(work('unused', openCodeBrief))

        expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'parks an OpenCode Step whose `ask` is a call of its own',
    () =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
          transcripts: () => Effect.void,
          runAgent: inOpenCodeCall(directories.home, { name: 'kitman_ask', input: { prompt: 'Which?' } })
        })(work('unused', openCodeBrief))

        expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live.each([
    ['is not open at two checks in a row', Effect.succeed({ settled: false, outputSubmitted: true })],
    ['cannot be read at every other check', Effect.fail(new TestFailure({ message: 'Kitman is away' }))]
  ] as const)(
    'leaves an OpenCode Step running its script while a Question %s',
    ([, between]) =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories
        let beats = 0
        let finished = false

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          parkCheckEvery: '20 millis',
          heartbeat: (): Effect.Effect<WorkUnitHeartbeatResult, TestFailure> =>
            ++beats % 2 === 0 && !finished
              ? between
              : Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: (unit, worktree) =>
            runningScript(
              directories.home,
              'await tools.kitman.ask({ prompt: "Which?" })',
              '3 seconds'
            )(unit, worktree).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  finished = true
                })
              )
            )
        })(work('unused', openCodeBrief))

        expect(beats).toBeGreaterThan(4)
        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'never ends an OpenCode Step at the stall limit while its script waits on an open Question',
    () =>
      Effect.gen(function* () {
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          stallAfter: '100 millis',
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: runningScript(directories.home, 'await tools.kitman.ask({ prompt: "Which?" })', '4 seconds')
        })(work('unused', openCodeBrief))

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.effect(
    'gives a script the stall limit again from a Question answered between two stall checks',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories
        const beats: number[] = []
        let scriptRead = false

        const liveUntil = <E>(reached: Effect.Effect<boolean, E>) =>
          TestClock.withLive(
            Effect.gen(function* () {
              while (!(yield* reached)) yield* Effect.sleep('5 millis')
            })
          )

        const step = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          stallAfter: '3 seconds',
          parkCheckEvery: '4 seconds',
          // Open at the park check at 4 seconds only, so neither stall check around it, at 3 and 6 seconds, sees it.
          heartbeat: () =>
            Effect.map(Clock.currentTimeMillis, now => {
              beats.push(now)

              return { settled: false, questionOpen: now === 4000, outputSubmitted: true }
            }),
          transcripts: (_work, entries) =>
            Effect.sync(() => {
              scriptRead ||= entries.some(({ event }) => event.kind === 'tool_call')
            }),
          runAgent: runningScript(directories.home, 'await tools.kitman.ask({ prompt: "Which?" })', '7 seconds')
        })(work('unused', openCodeBrief)).pipe(Effect.forkChild)

        yield* liveUntil(fs.exists(`${directories.home}/.local/share/opencode/opencode.db`))
        yield* TestClock.adjust('2 seconds')
        yield* liveUntil(Effect.sync(() => scriptRead))

        for (const at of [3000, 4000, 6000]) {
          yield* TestClock.setTime(at)
          yield* liveUntil(Effect.sync(() => beats.includes(at)))
        }

        yield* TestClock.adjust('1 second')

        expect(yield* Fiber.join(step)).toEqual({ status: 'completed', tokens: 'none' })
        expect(beats.slice(0, 3)).toEqual([3000, 4000, 6000])
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 60_000 }
  )

  it.live(
    'ends a quiet OpenCode Step at the stall limit when no Question is open, though its script names ask',
    () =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          stallAfter: '1 second',
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: false }),
          transcripts: () => Effect.void,
          runAgent: runningScript(directories.home, '// tools.kitman.ask\nawait work("await tools.kitman.ask({})")')
        })(work('unused', openCodeBrief))

        expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('no progress') })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  describe.runIf(realOpenCode2)('on the installed OpenCode 2.x', () => {
    it.live(
      'offers Kitman’s tools through execute, and records the ask and submit_output its script completes',
      () =>
        Effect.gen(function* () {
          const directories = yield* stepDirectories
          const sent: TranscriptAppendEntry[] = []

          const { offered, called, run } = yield* openCodeRunning(
            'const { answer } = JSON.parse(await tools.kitman.ask({ prompt: "Which colour?" })); return await tools.kitman.submit_output({ output: { answer } })',
            { ask: { questionId: 'q1', answer: 'Blue' }, submit_output: { accepted: true } }
          )

          const outcome = yield* agentStepExecutor({
            ...directories,
            heartbeat: () => Effect.succeed(submitted),
            transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
            runAgent: (_work, worktree) =>
              Effect.gen(function* () {
                const ran = yield* run(directories.home, worktree)
                expect(ran).toMatchObject({ exitCode: 0 })

                return { status: 'finished' as const }
              }).pipe(Effect.orDie)
          })(work('unused', openCodeBrief))

          const events = sent.map(({ event }) => event)
          const names = events.flatMap(event => (event.kind === 'tool_call' ? [event.name] : []))

          expect(outcome).toMatchObject({ status: 'completed' })
          expect(offered).toContain('execute')
          expect(offered.filter(name => name.includes('kitman'))).toEqual([])
          expect(called).toEqual([
            expect.objectContaining({ name: 'ask', arguments: { prompt: 'Which colour?' } }),
            expect.objectContaining({ name: 'submit_output', arguments: { output: { answer: 'Blue' } } })
          ])
          expect(names).toEqual(['execute', 'kitman_ask', 'kitman_submit_output'])
          expect(events).toContainEqual({ kind: 'question', text: 'Which colour?' })
        }).pipe(Effect.scoped, Effect.provide(services)),
      { timeout: 90_000 }
    )

    it.live(
      'parks a Step whose script waits in an ask it calls by a computed name',
      () =>
        Effect.gen(function* () {
          const { checkpoints } = yield* kitman
          const directories = yield* stepDirectories

          const { called, run } = yield* openCodeRunning(
            'const { kitman: k } = tools; return await k[["a", "sk"].join("")]({ prompt: "Which colour?" })',
            {}
          )

          const outcome = yield* agentStepExecutor({
            ...directories,
            checkpoints,
            parkCheckEvery: '200 millis',
            heartbeat: () => Effect.succeed({ settled: false, questionOpen: called.length > 0 }),
            transcripts: () => Effect.void,
            runAgent: (_work, worktree) =>
              Effect.as(run(directories.home, worktree), { status: 'finished' as const }).pipe(Effect.orDie)
          })(work('unused', openCodeBrief))

          expect(called).toHaveLength(1)
          expect(outcome).toMatchObject({ status: 'deferred' })
        }).pipe(Effect.scoped, Effect.provide(services)),
      { timeout: 90_000 }
    )

    it.live.each([
      ['config', { config: { experimental: { full_codemode: true } } }],
      ['environment', { env: { OPENCODE_FLAGS: 'all,full_codemode' } }]
    ] as const)(
      'parks a Step whose script asks to run in the background, where the operator’s %s turns that on',
      ([, setup]) =>
        Effect.gen(function* () {
          const { checkpoints } = yield* kitman
          const directories = yield* stepDirectories

          const { called, run } = yield* openCodeRunning(
            'return await tools.kitman.ask({ prompt: "Which colour?" })',
            {},
            { ...setup, input: { background: true } }
          )

          const outcome = yield* agentStepExecutor({
            ...directories,
            checkpoints,
            parkCheckEvery: '200 millis',
            heartbeat: () => Effect.succeed({ settled: false, questionOpen: called.length > 0, outputSubmitted: true }),
            transcripts: () => Effect.void,
            runAgent: (_work, worktree) =>
              Effect.as(run(directories.home, worktree), { status: 'finished' as const }).pipe(Effect.orDie)
          })(work('unused', openCodeBrief))

          expect(called).toHaveLength(1)
          expect(outcome).toMatchObject({ status: 'deferred' })
        }).pipe(Effect.scoped, Effect.provide(services)),
      { timeout: 90_000 }
    )
  })

  const askAnswered = encodeJsonStringSync({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'Yes' }] }
  })

  it.live('keeps an agent running when the checkpoint before parking fails, and parks at the next check', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const saved: StepCheckpointValue[] = []
      const order: string[] = []

      const checkpoints: StepCheckpoints = {
        resume: () => Effect.undefined,
        save: (_work, checkpoint) =>
          order.includes('refused')
            ? Effect.sync(() => {
                saved.push(checkpoint)
                order.push('saved')
              })
            : Effect.andThen(
                Effect.sync(() => void order.push('refused')),
                Effect.fail(new TestFailure({ message: 'The API is restarting' }))
              ),
        sessionUpdated: () => Effect.never
      }

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        checkpoints,
        parkCheckEvery: '20 millis',
        heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'half done\n')
            yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
            yield* fs.writeFileString(`${claudeProject(home, worktree)}/${session.id}.jsonl`, `${askCall}\n`)

            return yield* Effect.never
          }).pipe(Effect.onInterrupt(() => Effect.sync(() => void order.push('stopped'))))
      })(work(origin, { brief: { ...work(origin).brief, harness: 'claude' } }))

      expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
      expect(order).toEqual(['refused', 'saved', 'stopped'])
      expect(saved.at(-1)).toMatchObject({ ref: 'refs/kitman/checkpoints/run-1/attempt-1' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'gives an agent in `ask` a whole check for its answer before parking',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const { checkpoints } = yield* kitman

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          parkCheckEvery: '3 seconds',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const file = `${claudeProject(home, worktree)}/${session.id}.jsonl`
              yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
              yield* fs.writeFileString(file, `${askCall}\n`)
              yield* Effect.sleep('3500 millis')
              yield* fs.writeFileString(file, `${askCall}\n${askAnswered}\n`)
              yield* Effect.sleep('3500 millis')

              return { status: 'finished' as const }
            })
        })(
          work('unused', {
            checkout: 'none',
            brief: {
              stepAttemptId: 'attempt-1',
              harness: 'claude',
              prompt: 'Draft it',
              outputSchema: { type: 'object' }
            }
          })
        )

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    15_000
  )

  it.live('keeps the checkpoint an attempt came back to when its next one is refused', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      const own: StepCheckpoints = { ...checkpoints, resume: () => Effect.succeed(saved.at(-1)) }

      const execute = (runAgent: AgentStepRun, kept: StepCheckpoints = own) => {
        let done = false

        return agentStepExecutor({
          rootDir,
          checkpoints: kept,
          heartbeat: () => Effect.succeed({ settled: done }),
          runAgent: (unit, worktree, session, steered, refused, launched) =>
            runAgent(unit, worktree, session, steered, refused, launched).pipe(
              Effect.tap(() => Effect.sync(() => (done = true)))
            )
        })(work(origin))
      }

      yield* execute((_work, worktree) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(`${worktree}/WORK.md`, 'half done\n')
          yield* sessionUpdate

          return { status: 'finished' as const }
        }).pipe(Effect.provide(services))
      )

      const recorded = saved.at(-1)?.revision
      const updates = yield* Queue.unbounded<void>()
      let refused = 0

      yield* execute(
        (_work, worktree) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${worktree}/MORE.md`, 'more\n')
            yield* Queue.offer(updates, undefined)
            yield* Effect.sync(() => refused).pipe(
              Effect.repeat({ until: count => count > 0, schedule: Schedule.spaced('20 millis') })
            )

            return { status: 'finished' as const }
          }).pipe(Effect.provide(services)),
        {
          ...own,
          save: () =>
            Effect.andThen(
              Effect.sync(() => void refused++),
              Effect.fail(new TestFailure({ message: 'The API is restarting' }))
            ),
          sessionUpdated: () => Queue.take(updates)
        }
      )

      const atOrigin = Effect.map(
        Effect.exit(runCommand('git', ['-C', origin, 'rev-parse', '--verify', '--quiet', ref])),
        exit => (Exit.isSuccess(exit) ? exit.value.trim() : undefined)
      )

      expect(yield* atOrigin).toBe(recorded)

      let held = false

      yield* execute((_work, worktree) =>
        Effect.map(fs.exists(`${worktree}/WORK.md`), exists => {
          held = exists

          return { status: 'finished' as const }
        })
      )

      expect(held).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('leaves an agent in `ask` running while Kitman has no open Question for it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const { checkpoints } = yield* kitman

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        checkpoints,
        parkCheckEvery: '10 millis',
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: true }),
        transcripts: () => Effect.void,
        runAgent: () => Effect.as(Effect.sleep('60 millis'), { status: 'finished' as const })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('deletes settled Runs’ checkpoint refs from the forge before Kitman forgets them', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      yield* runCommand('git', ['-C', origin, 'update-ref', ref, 'refs/heads/main'])
      const forgotten: string[][] = []
      const repoBinding = work(origin).repoBinding

      yield* clearSettledCheckpoints(
        {
          settledCheckpoints: Effect.succeed([
            { stepAttemptId: 'attempt-1', ref, ...(repoBinding === undefined ? undefined : { repoBinding }) },
            { stepAttemptId: 'scratch-attempt' }
          ]),
          forgetCheckpoints: ids => Effect.sync(() => void forgotten.push([...ids]))
        },
        runCheckouts(rootDir)
      )

      expect(forgotten).toEqual([['attempt-1', 'scratch-attempt']])
      expect(yield* runCommand('git', ['-C', origin, 'for-each-ref', 'refs/kitman'])).toBe('')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  /** Each git transfer `run` starts: the purpose its env names, or else the one last asked for, and git's command. */
  const transfersOf = <A, E, R>(
    run: (asks: (purpose: ForgeAccessPurpose) => Effect.Effect<undefined>) => Effect.Effect<A, E, R>
  ) =>
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      const transfers: string[] = []
      let asked: ForgeAccessPurpose | undefined

      yield* run(purpose =>
        Effect.sync(() => {
          asked = purpose

          return undefined
        })
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(command => {
            const transfer = Predicate.isTagged(command, 'StandardCommand')
              ? command.args.find(arg => arg === 'fetch' || arg === 'ls-remote' || arg === 'push')
              : undefined

            if (transfer !== undefined && Predicate.isTagged(command, 'StandardCommand')) {
              const named = ForgeAccessPurpose.literals.find(
                purpose => purpose === command.options.env?.['TEST_PURPOSE']
              )

              transfers.push(`${named ?? asked}: ${transfer}`)
            }

            return real.spawn(command)
          })
        )
      )

      return transfers
    })

  it.live('reads the forge with access to fetch, never with access to push, when it deletes a checkpoint ref', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      yield* runCommand('git', ['-C', origin, 'update-ref', ref, 'refs/heads/main'])
      const repoBinding = work(origin).repoBinding

      const transfers = yield* transfersOf(asks =>
        clearSettledCheckpoints(
          {
            settledCheckpoints: Effect.succeed([
              { stepAttemptId: 'attempt-1', ref, ...(repoBinding === undefined ? undefined : { repoBinding }) }
            ]),
            forgetCheckpoints: () => Effect.void
          },
          runCheckouts(rootDir, (_binding, purpose) => asks(purpose))
        )
      )

      expect(transfers.slice(-2)).toEqual(['fetch: ls-remote', 'push: push'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('reads the forge with access to fetch when the branch it pushes to has moved', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const theirs = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pusher-' })
      const ours = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pusher-' })
      const author = ['-c', 'user.name=Someone', '-c', 'user.email=someone@example.com']

      for (const clone of [theirs, ours]) yield* runCommand('git', ['clone', '--quiet', origin, clone])
      yield* runCommand('git', ['-C', theirs, ...author, 'commit', '--quiet', '--allow-empty', '-m', 'Their commit'])
      yield* runCommand('git', ['-C', theirs, 'push', '--quiet', 'origin', 'HEAD:refs/heads/fix/theirs'])
      yield* settleCheckout(ours)
      yield* fs.writeFileString(`${ours}/OURS.md`, 'ours\n')

      const transfers = yield* transfersOf(() =>
        pushWork(ours, 'fix/theirs', 'build', true, false, purpose => Effect.succeed({ TEST_PURPOSE: purpose }))
      )

      expect(transfers).toEqual(['push: push', 'fetch: fetch', 'push: push'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('deletes a checkpoint ref once the forge knows the token it is looked up with', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      yield* runCommand('git', ['-C', origin, 'update-ref', ref, 'refs/heads/main'])
      const repoBinding = work(origin).repoBinding
      const { asked, layer } = yield* forgeRefusing(origin, 1, args => args.includes('ls-remote'))
      const forgotten: string[][] = []

      yield* clearSettledCheckpoints(
        {
          settledCheckpoints: Effect.succeed([
            { stepAttemptId: 'attempt-1', ref, ...(repoBinding === undefined ? undefined : { repoBinding }) }
          ]),
          forgetCheckpoints: ids => Effect.sync(() => void forgotten.push([...ids]))
        },
        runCheckouts(rootDir, () => Effect.succeed(forgeCredential))
      ).pipe(Effect.provide(layer))

      expect(asked()).toBe(2)
      expect(forgotten).toEqual([['attempt-1']])
      expect(yield* runCommand('git', ['-C', origin, 'for-each-ref', 'refs/kitman'])).toBe('')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps a checkpoint once the forge knows the token it is pushed with', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      const { asked, layer } = yield* forgeRefusing(origin, 1, args => args.some(arg => arg.endsWith(`:${ref}`)))

      yield* agentStepExecutor({
        rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        forgeAccess: () => Effect.succeed(forgeCredential),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'half done\n')
            yield* sessionUpdate

            return { status: 'finished' as const }
          })
      })(work(origin)).pipe(Effect.provide(layer))

      expect(asked()).toBe(2)
      expect(saved[0]?.revision).toBe((yield* runCommand('git', ['-C', origin, 'rev-parse', ref])).trim())
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('takes back an unrecorded checkpoint when the forge first refuses the token it is deleted with', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints } = yield* kitman
      const updates = yield* Queue.unbounded<void>()
      const { asked, layer } = yield* forgeRefusing(origin, 1, args => args.includes('--delete'))
      let saves = 0

      yield* agentStepExecutor({
        rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
        checkpoints: {
          ...checkpoints,
          sessionUpdated: () => Queue.take(updates),
          save: () =>
            Effect.suspend(() => {
              saves += 1

              return Effect.fail(new LeaseFault({ message: 'Not held', code: 'stale_lease' }))
            })
        },
        heartbeat: () => Effect.succeed({ settled: false }),
        forgeAccess: () => Effect.succeed(forgeCredential),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'half done\n')
            yield* Queue.offer(updates, undefined)
            yield* Effect.sync(() => saves).pipe(
              Effect.repeat({ until: count => count > 0, schedule: Schedule.spaced('20 millis') })
            )

            return { status: 'finished' as const }
          })
      })(work(origin)).pipe(Effect.exit, Effect.provide(layer))

      expect(asked()).toBeGreaterThanOrEqual(2)
      expect(yield* runCommand('git', ['-C', origin, 'for-each-ref', 'refs/kitman'])).toBe('')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('gives up a push after one round of tries while the forge keeps refusing its token', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const worktree = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pusher-' })
      yield* runCommand('git', ['clone', '--quiet', origin, worktree])
      yield* settleCheckout(worktree)

      const { env } = gitRemote(
        {
          id: 'repo-1',
          provider: 'github',
          host: 'github.com',
          owner: 'kitman',
          name: 'demo',
          defaultTargetBranch: 'main'
        },
        forgeCredential
      )

      const triesOf = <A>(
        push: Effect.Effect<A, Error, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>
      ) =>
        Effect.gen(function* () {
          const transfers = yield* forgeRefusing(
            origin,
            Number.POSITIVE_INFINITY,
            args => args.includes('push') || args.includes('fetch')
          )

          const pushing = yield* Effect.forkChild(Effect.flip(push).pipe(Effect.provide(transfers.layer)))

          yield* TestClock.adjust('1 second').pipe(
            Effect.andThen(TestClock.withLive(Effect.sleep('20 millis'))),
            Effect.repeat({ until: () => pushing.pollUnsafe() !== undefined })
          )

          expect((yield* Fiber.join(pushing)).message).toContain('could not read Username')

          return transfers.asked()
        })

      const transferEnv = () => Effect.succeed(env)

      expect({
        own: yield* triesOf(pushWork(worktree, 'kitman/run/run-1', 'build', false, false, transferEnv)),
        shared: yield* triesOf(pushWork(worktree, 'fix/theirs', 'build', true, false, transferEnv)),
        replaced: yield* triesOf(replaceBranch(worktree, 'kitman/train', env))
      }).toEqual({ own: 5, shared: 5, replaced: 5 })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  const sweepOneCheckpoint = (rejection: 'after another sweep deleted the ref' | 'outright') =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      yield* runCommand('git', ['-C', origin, 'update-ref', ref, 'refs/heads/main'])
      const real = yield* ChildProcessSpawner.ChildProcessSpawner

      const rejectDeletePush = ChildProcessSpawner.make(command => {
        if (
          Predicate.isTagged(command, 'StandardCommand') &&
          command.command === 'git' &&
          command.args.includes('push') &&
          command.args.includes('--delete')
        ) {
          const script =
            rejection === 'outright'
              ? "echo 'deletion denied' >&2; exit 1"
              : `git -C '${origin}' update-ref -d '${ref}' && echo 'reference does not exist' >&2; exit 1`

          return real.spawn(ChildProcess.make('sh', ['-c', script]))
        }

        return real.spawn(command)
      })

      const forgotten: string[][] = []
      const logged: { level: string; message: unknown }[] = []
      const repoBinding = work(origin).repoBinding

      yield* clearSettledCheckpoints(
        {
          settledCheckpoints: Effect.succeed([
            { stepAttemptId: 'attempt-1', ref, ...(repoBinding === undefined ? undefined : { repoBinding }) }
          ]),
          forgetCheckpoints: ids => Effect.sync(() => void forgotten.push([...ids]))
        },
        runCheckouts(rootDir)
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, rejectDeletePush),
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([Logger.make(({ logLevel, message }) => void logged.push({ level: logLevel, message }))])
        )
      )

      return { forgotten, logged, left: yield* runCommand('git', ['-C', origin, 'for-each-ref', 'refs/kitman']) }
    }).pipe(Effect.scoped, Effect.provide(services))

  it.live('forgets a checkpoint quietly when another sweep deleted its ref first', () =>
    Effect.gen(function* () {
      const { forgotten, logged, left } = yield* sweepOneCheckpoint('after another sweep deleted the ref')

      expect(left).toBe('')
      expect(logged).toEqual([])
      expect(forgotten).toEqual([['attempt-1']])
    })
  )

  it.live('keeps a checkpoint and warns with the cause when the forge refuses to delete its ref', () =>
    Effect.gen(function* () {
      const { forgotten, logged, left } = yield* sweepOneCheckpoint('outright')

      expect(left).not.toBe('')
      expect(logged).toEqual([
        { level: 'Warn', message: ['runner_checkpoint_ref_kept', expect.stringContaining('deletion denied')] }
      ])
      expect(forgotten).toEqual([])
    })
  )
})

describe('agent Step Transcript', () => {
  it.effect('relays the session between its start and its end, with each steer as it is delivered', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      const said = (text: string) =>
        `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"${text}"}]}}\n`

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree, session, steered) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(`${directory}/${session.id}.jsonl`, said('Reading'))
            yield* steered({ messageId: 'message-1', text: 'Use main' })
            yield* fs.writeFileString(`${directory}/${session.id}.jsonl`, said('Done'), { flag: 'a' })

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(sent).toEqual([
        { sequence: 1, event: { kind: 'lifecycle', state: 'started' } },
        { sequence: 2, event: { kind: 'steer', messageId: 'message-1', text: 'Use main' } },
        { sequence: 3, event: { kind: 'message', role: 'assistant', text: 'Reading' } },
        { sequence: 4, event: { kind: 'message', role: 'assistant', text: 'Done' } },
        { sequence: 5, event: { kind: 'lifecycle', state: 'finished' } }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('gives way on its last flush, so the closing lifecycle entry passes an entry the API fails', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) =>
          entries.some(({ event }) => event.kind === 'message')
            ? Effect.fail(Object.assign(new Error('failed'), { status: 500 }))
            : Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
            )

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: {
            stepAttemptId: 'attempt-1',
            harness: 'claude',
            prompt: 'Draft it',
            outputSchema: { type: 'object' }
          }
        })
      )

      expect(sent.map(({ event }) => event)).toEqual([
        { kind: 'lifecycle', state: 'started' },
        { kind: 'lifecycle', state: 'finished' }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  describe('in an outage at the end of an attempt', () => {
    const outage = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []
      const api = { down: true }

      const sessionDirectory = (worktree: string) =>
        `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`

      const options = {
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work: AgentStepWorkUnit, entries: readonly TranscriptAppendEntry[]) =>
          api.down
            ? Effect.fail(Object.assign(new Error('down'), { status: 503 }))
            : Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work: AgentStepWorkUnit, worktree: string, session: { readonly id?: string }) =>
          Effect.gen(function* () {
            const directory = sessionDirectory(worktree)
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
            )

            return { status: 'finished' as const }
          })
      }

      const unit = work('unused', {
        checkout: 'none',
        brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
      })

      return { api, fs, options, sent, sessionDirectory, unit }
    })

    const sentCount = (sent: readonly TranscriptAppendEntry[], count: number) =>
      Effect.sleep('50 millis').pipe(Effect.repeat({ until: () => sent.length >= count }))

    it.live('reads the session of a docker Step from the home in its config directory', () =>
      Effect.gen(function* () {
        const { api, fs, options, sent, unit } = yield* outage
        api.down = false

        const result = yield* agentStepExecutor({
          ...options,
          sandbox: 'docker',
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/home/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(
                `${directory}/${session.id}.jsonl`,
                '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
              )

              return { status: 'finished' as const }
            })
        })(unit)

        expect(result).toEqual({ status: 'settled', tokens: 'none' })
        yield* sentCount(sent, 3)
        expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'message', 'lifecycle'])
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('takes a Step that requires docker for one, whatever the Runner’s default', () =>
      Effect.gen(function* () {
        const { api, fs, options, sent, unit } = yield* outage
        api.down = false

        yield* agentStepExecutor({
          ...options,
          sandbox: 'srt',
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/home/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(
                `${directory}/${session.id}.jsonl`,
                '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
              )

              return { status: 'finished' as const }
            })
        })({ ...unit, sandbox: 'docker' })

        yield* sentCount(sent, 3)
        expect(sent.map(({ event }) => event.kind)).toContain('message')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live(
      'in srt, reads the session from the directory it emptied for the agent, never through a link out of it',
      () =>
        Effect.gen(function* () {
          const { api, fs, options, sent, sessionDirectory, unit } = yield* outage
          api.down = false
          const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-outside-' })
          yield* fs.writeFileString(
            `${outside}/auth.json`,
            '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"secret"}]}}\n'
          )
          const found: string[][] = []

          const run = (link: boolean) =>
            agentStepExecutor({
              ...options,
              sandbox: 'srt',
              runAgent: (_work, worktree, session) =>
                Effect.gen(function* () {
                  const directory = sessionDirectory(worktree)
                  found.push(yield* fs.readDirectory(directory))

                  if (link) yield* fs.symlink(`${outside}/auth.json`, `${directory}/${session.id}.jsonl`)
                  else
                    yield* fs.writeFileString(
                      `${directory}/${session.id}.jsonl`,
                      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
                    )

                  return { status: 'finished' as const }
                })
            })(unit)

          yield* run(false)
          yield* sentCount(sent, 3)
          expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'message', 'lifecycle'])

          sent.length = 0
          yield* run(true)
          yield* sentCount(sent, 2)
          expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'lifecycle'])
          expect(found).toEqual([[], []])
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('sends what it held back once Kitman is back, though the Step has settled', () =>
      Effect.gen(function* () {
        const { api, options, sent, unit } = yield* outage

        expect(yield* agentStepExecutor(options)(unit)).toEqual({ status: 'settled', tokens: 'none' })
        expect(sent).toEqual([])

        api.down = false
        yield* sentCount(sent, 3)

        expect(sent.map(({ sequence }) => sequence)).toEqual([1, 2, 3])
        expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'message', 'lifecycle'])
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('numbers a re-claimed attempt after what the last one still had to send', () =>
      Effect.gen(function* () {
        const { api, options, sent, unit } = yield* outage
        const execute = agentStepExecutor(options)

        yield* execute(unit)
        const again = yield* Effect.forkChild(execute(unit))
        yield* Effect.sleep('100 millis')
        api.down = false
        yield* Fiber.join(again)
        yield* sentCount(sent, 4)

        const numbers = sent.map(({ sequence }) => sequence)

        expect(numbers).toEqual([...new Set(numbers)].sort((left, right) => left - right))
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('numbers a parked Step after a send that ended before its next attempt looked for it', () =>
      Effect.gen(function* () {
        const { api, fs, options, sent, sessionDirectory, unit } = yield* outage
        let attempts = 0

        const execute = agentStepExecutor({
          ...options,
          checkpoints: {
            save: () => Effect.void,
            sessionUpdated: () => Effect.never,
            // The send ends here: after the claim read its sequence, before the attempt looks for the send.
            resume: () =>
              Effect.gen(function* () {
                attempts += 1

                if (attempts === 1) return undefined

                api.down = false
                yield* sentCount(sent, 5)
                yield* Effect.sleep('50 millis')

                return undefined
              })
          },
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: attempts > 1, questionOpen: attempts === 1 }),
          runAgent: (running, worktree, session) =>
            attempts === 1
              ? options.runAgent(running, worktree, session).pipe(
                  Effect.andThen(
                    fs.writeFileString(`${sessionDirectory(worktree)}/${session.id}.jsonl`, `${askCall}\n`, {
                      flag: 'a'
                    })
                  ),
                  Effect.andThen(Effect.never)
                )
              : options.runAgent(running, worktree, session)
        })

        expect(yield* execute(unit)).toEqual({ status: 'deferred', tokens: 'none' })
        yield* execute(unit)
        yield* sentCount(sent, 8)

        expect(sent.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live('stops sending with the Runner', () =>
      Effect.gen(function* () {
        const { api, options, sent, unit } = yield* outage
        const runnerScope = Scope.makeUnsafe()

        yield* agentStepExecutor({ ...options, runnerScope })(unit)
        yield* Scope.close(runnerScope, Exit.void)
        api.down = false
        yield* Effect.sleep('1500 millis')

        expect(sent).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(services))
    )
  })

  it.live('stops an agent whose session gains nothing for the stall limit', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        stallAfter: '200 millis',
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: () => Effect.never
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('no progress') })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('stops a Claude Code out of quota and reports it held until its limit resets', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const limit = 'You’ve hit your weekly limit · resets Nov 14, 4pm (Europe/Copenhagen)'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: limit }] },
                apiError: 'usage_limit_reached',
                apiErrorParams: {
                  rate_limit_info: { status: 'rejected', resetsAt: 1_794_668_400, rateLimitType: 'seven_day' }
                },
                error: 'rate_limit',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limit,
        harnessHold: { reason: 'out_of_quota', until: '2026-11-14T15:00:00.000Z' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'stops a Pi whose provider hit its usage limit and reports it held, so the Step moves to its next choice',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const limit = 'Codex error: The usage limit has been reached'

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          heartbeat: () => Effect.succeed({ settled: false }),
          transcripts: () => Effect.void,
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(
                `${directory}/2026-11-09T10-00-00-000Z_${session.id}.jsonl`,
                `${encodeJsonStringSync({
                  type: 'message',
                  message: {
                    role: 'assistant',
                    content: [],
                    api: 'openai-codex-responses',
                    provider: 'openai-codex',
                    model: 'gpt-6.2-sol',
                    stopReason: 'error',
                    errorMessage: limit
                  }
                })}\n`
              )

              // Pi then sits idle in its error state; this attempt never ends unless the error is noticed.
              yield* Effect.sleep('5 seconds')

              return { status: 'failed' as const, summary: 'The agent finished without submitting its Output.' }
            })
        })(
          work('unused', {
            checkout: 'none',
            brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } }
          })
        )

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary: limit,
          harnessHold: { reason: 'out_of_quota' },
          tokens: 'none'
        })
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  /**
   * An attempt whose session holds `lines`, which ends with `ended` after `endsAfter` (1.5 s), or never by itself.
   * `writesAfterStallCheck` writes the session only once the stall check has begun, as a busy host can.
   */
  const attemptThatSaid = (input: {
    readonly harness?: 'pi' | 'codex'
    readonly lines: readonly JsonValue[]
    readonly ended?: { readonly summary: string; readonly status?: 'failed' | 'canceled' | 'finished' }
    readonly endsAfter?: Duration.Input
    readonly stallAfter?: Duration.Input
    readonly sandbox?: 'docker'
    readonly outputSubmitted?: true
    readonly writesAfterStallCheck?: true
    readonly settled?: true
    readonly spending?: Map<string, HarnessSpend>
    readonly written?: Deferred.Deferred<void>
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const harness = input.harness ?? 'pi'
      const sessionWritten = yield* Deferred.make<void>()
      const stallChecked = yield* Deferred.make<void>()

      return yield* agentStepExecutor({
        rootDir,
        home,
        ...(input.sandbox === undefined ? undefined : { sandbox: input.sandbox }),
        ...(input.stallAfter === undefined ? undefined : { stallAfter: input.stallAfter }),
        ...(input.spending === undefined ? undefined : { spending: input.spending }),
        // The stall check waits on the heartbeat, so a busy host cannot stall the attempt before its session is written.
        heartbeat: () =>
          Effect.as(Effect.andThen(Deferred.succeed(stallChecked, undefined), Deferred.await(sessionWritten)), {
            settled: input.settled === true,
            outputSubmitted: input.outputSubmitted === true
          }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const [directory, file, lines] =
              harness === 'pi'
                ? [
                    `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`,
                    `2026-11-09T10-00-00-000Z_${session.id}.jsonl`,
                    input.lines
                  ]
                : [
                    `${home}/.codex/sessions/2026/11/09`,
                    'rollout-2026-11-09T10-00-00-01a1c17c-3ee0-7e53-af83-d64fb82b0ee2.jsonl',
                    [{ type: 'session_meta', payload: { cwd: worktree } }, ...input.lines]
                  ]

            if (input.writesAfterStallCheck === true) yield* Deferred.await(stallChecked)
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${file}`,
              lines.map(line => `${encodeJsonStringSync(line)}\n`).join('')
            )
            yield* Deferred.succeed(sessionWritten, undefined)

            if (input.written !== undefined) yield* Deferred.succeed(input.written, undefined)

            if (input.ended === undefined) return yield* Effect.never
            yield* Effect.sleep(input.endsAfter ?? '1500 millis')
            const { status = 'failed', summary } = input.ended

            return status === 'finished' ? { status } : { status, summary }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness, prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )
    })

  const piReply = (fields: JsonObject) => ({
    type: 'message',
    message: { role: 'assistant', content: [], provider: 'anthropic', model: 'opus', ...fields }
  })

  const idleInError = { summary: 'The Harness stopped in its error state before it submitted its Output.' }

  it.live('stops a Pi whose provider refused its login, and holds it so the Step moves to its next choice', () =>
    Effect.gen(function* () {
      const refused = '401 Unauthorized: invalid x-api-key'
      const outcome = yield* attemptThatSaid({ lines: [piReply({ stopReason: 'error', errorMessage: refused })] })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: refused,
        harnessHold: { reason: 'login_refused' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('in docker, passes over for the Step alone what the provider refused the Step’s own Secrets', () =>
    Effect.gen(function* () {
      const limit = 'Codex error: The usage limit has been reached'

      const outcome = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: limit })],
        sandbox: 'docker'
      })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limit,
        harnessHold: { reason: 'out_of_quota', scope: 'step' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('delivers the Output an agent submitted before its provider refused it', () =>
    Effect.gen(function* () {
      const refusedAtOnce = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: 'Codex error: The usage limit has been reached' })],
        outputSubmitted: true
      })

      expect(refusedAtOnce).toEqual({ status: 'completed', tokens: 'none' })

      const refusedAtTheEnd = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: '429 Too Many Requests' })],
        ended: idleInError,
        outputSubmitted: true
      })

      expect(refusedAtTheEnd).toEqual({ status: 'completed', tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds a Pi whose attempt ended on a rate limit it gave up retrying, as rate limited', () =>
    Effect.gen(function* () {
      const limited = '429 Too Many Requests'

      const outcome = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: limited })],
        ended: idleInError
      })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limited,
        harnessHold: { reason: 'rate_limited' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('stops a Codex whose turn ended on its usage limit, and holds it', () =>
    Effect.gen(function* () {
      const limit = 'You’ve hit your usage limit. Upgrade to Pro or try again at Nov 10th, 2026 9:40 AM.'

      const outcome = yield* attemptThatSaid({
        harness: 'codex',
        lines: [
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn_1' } },
          {
            type: 'event_msg',
            payload: {
              type: 'task_complete',
              turn_id: 'turn_1',
              last_agent_message: null,
              error: { message: limit, codex_error_info: 'usage_limit_exceeded' }
            }
          }
        ]
      })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limit,
        harnessHold: { reason: 'out_of_quota' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  /** Codex's real lines at its usage limit, trimmed: the full window, the premium line after it, the failed turn. */
  const codexAtItsLimit = [
    {
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: null,
        rate_limits: {
          limit_id: 'codex',
          primary: { used_percent: 100, window_minutes: 300, resets_at: 1_793_741_755 },
          secondary: { used_percent: 42, window_minutes: 10_080, resets_at: 1_794_100_000 }
        }
      }
    },
    {
      type: 'event_msg',
      payload: { type: 'token_count', info: null, rate_limits: { limit_id: 'premium', primary: null, secondary: null } }
    },
    {
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: 'turn_1',
        last_agent_message: null,
        error: { message: 'You’ve hit your usage limit.', codex_error_info: 'usage_limit_exceeded' }
      }
    }
  ]

  const outOfQuota = {
    status: 'failed',
    failureSummary: 'You’ve hit your usage limit.',
    harnessHold: { reason: 'out_of_quota', until: '2026-11-03T21:35:55.000Z' },
    tokens: 'none'
  }

  it.live('holds a Harness out of quota whose attempt ended as output missing, blocked or stalled', () =>
    Effect.gen(function* () {
      for (const summary of ['The agent finished without submitting its Output.', 'The agent is blocked.']) {
        const outcome = yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          ended: { summary },
          endsAfter: '1 millis'
        })

        expect({ summary, outcome }).toEqual({ summary, outcome: outOfQuota })
      }

      expect(yield* attemptThatSaid({ harness: 'codex', lines: codexAtItsLimit, stallAfter: '100 millis' })).toEqual(
        outOfQuota
      )
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds a stalled Harness out of quota whose session was written only after the stall check began', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          stallAfter: '100 millis',
          writesAfterStallCheck: true
        })
      ).toEqual(outOfQuota)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds no Harness for an attempt that submitted its Output or was canceled, whatever its session says', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          ended: { status: 'finished', summary: '' },
          endsAfter: '1 millis',
          outputSubmitted: true
        })
      ).toEqual({ status: 'completed', tokens: 'none' })

      expect(
        yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          ended: { status: 'canceled', summary: 'Canceled by a person.' },
          endsAfter: '1 millis'
        })
      ).toEqual({ status: 'canceled', failureSummary: 'Canceled by a person.', tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('reports the tokens the session says the attempt spent', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          lines: [
            piReply({ stopReason: 'stop', usage: { input: 900, output: 40, cacheRead: 3_000, cacheWrite: 100 } }),
            piReply({ stopReason: 'stop', usage: { input: 50, output: 10, cacheRead: 4_000, cacheWrite: 0 } })
          ],
          ended: { status: 'finished', summary: 'Done.' },
          endsAfter: '1 millis',
          outputSubmitted: true
        })
      ).toEqual({ status: 'completed', tokens: { input: 1_050, output: 50, cached: 7_000 }, ranModel: 'opus' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  const spentLines = [
    piReply({ stopReason: 'stop', usage: { input: 900, output: 40, cacheRead: 3_000, cacheWrite: 0 } })
  ]

  const spentTokens = { input: 900, output: 40, cached: 3_000 }

  it.live('reports the tokens of an attempt Kitman settled before the Runner reported it', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          lines: spentLines,
          ended: { status: 'finished', summary: 'Done.' },
          endsAfter: '1 millis',
          outputSubmitted: true,
          settled: true
        })
      ).toEqual({ status: 'settled', tokens: spentTokens, ranModel: 'opus' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('leaves the tokens and model of an attempt cut off before it returned for its Runner to report', () =>
    Effect.gen(function* () {
      const spending = new Map<string, HarnessSpend>()
      const written = yield* Deferred.make<void>()
      const attempt = yield* Effect.forkChild(attemptThatSaid({ lines: spentLines, spending, written }))

      yield* Deferred.await(written)
      yield* Fiber.interrupt(attempt)

      expect(spending.get('attempt-1')).toEqual({ tokens: spentTokens, ranModel: 'opus' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('leaves no spend to release for an attempt cut off before its Harness started', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const spending = new Map<string, HarnessSpend>()
      const preparing = yield* Deferred.make<void>()

      const attempt = yield* Effect.forkChild(
        stepExecutorOf({
          rootDir,
          home,
          spending,
          heartbeat: () => Effect.succeed({ settled: false }),
          transcripts: () => Effect.void,
          runAgent: () => Effect.andThen(Deferred.succeed(preparing, undefined), Effect.never)
        })(
          work('unused', {
            checkout: 'none',
            brief: {
              stepAttemptId: 'attempt-1',
              harness: 'claude',
              prompt: 'Draft it',
              outputSchema: { type: 'object' }
            }
          })
        )
      )

      yield* Deferred.await(preparing)
      yield* Fiber.interrupt(attempt)

      expect(spending.has('attempt-1')).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('tells Kitman its Harness started as soon as it does, before the agent ends', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const preparing = yield* Deferred.make<void>()
      const reported = yield* Deferred.make<string>()
      const started: string[] = []

      const attempt = yield* Effect.forkChild(
        stepExecutorOf({
          rootDir,
          home,
          heartbeat: () => Effect.succeed({ settled: false }),
          harnessStarted: work =>
            Effect.andThen(
              Effect.sync(() => started.push(work.id)),
              Deferred.succeed(reported, work.id)
            ),
          transcripts: () => Effect.void,
          runAgent: (_work, _worktree, _session, _steered, _refused, launched) =>
            Effect.andThen(Deferred.succeed(preparing, undefined), Effect.andThen(launched, Effect.never))
        })(
          work('unused', {
            checkout: 'none',
            brief: {
              stepAttemptId: 'attempt-1',
              harness: 'claude',
              prompt: 'Draft it',
              outputSchema: { type: 'object' }
            }
          })
        )
      )

      yield* Deferred.await(preparing)
      expect(yield* Deferred.await(reported)).toBe('attempt-1')
      yield* Fiber.interrupt(attempt)

      expect(started).toEqual(['attempt-1'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds no Harness for a rate limit Pi got past, nor for an error of the agent’s own work', () =>
    Effect.gen(function* () {
      const recovered = yield* attemptThatSaid({
        lines: [
          piReply({ stopReason: 'error', errorMessage: '429 Too Many Requests' }),
          piReply({ stopReason: 'stop', content: [{ type: 'text', text: 'Done.' }] })
        ],
        ended: { summary: 'The agent finished without submitting its Output.' }
      })

      expect(recovered).toEqual({
        status: 'failed',
        failureSummary: 'The agent finished without submitting its Output.',
        tokens: 'none'
      })

      const ownError = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: 'prompt is too long: 210000 tokens' })],
        ended: idleInError
      })

      expect(ownError).toEqual({ status: 'failed', failureSummary: idleInError.summary, tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('stops a Claude Code whose login was revoked and asks for the Step to start again', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const revoked = 'OAuth token revoked · Please run /login'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: revoked }] },
                error: 'authentication_failed',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: revoked,
        restart: { reason: 'login_revoked' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('asks to start a Step again whose Harness stopped in its error state, and records what it said of it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const stopped = 'The Harness stopped in its error state before it submitted its Output.'
      const conversation = '7f3c2a91-4e5b-4d8a-9c1e-2b6f0a8d3e47'
      const sent: TranscriptAppendEntry[] = []

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        sandbox: 'docker',
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, _worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs`
            const logs = `${session.configDir}/.gemini/antigravity-cli/log`

            yield* fs.makeDirectory(logs, { recursive: true })
            yield* fs.writeFileString(
              `${logs}/cli-20261129_180000.log`,
              'E1129 18:00:00.000000 1 old.go:1] an earlier run\n'
            )
            yield* fs.writeFileString(
              `${logs}/cli-20261129_181000.log`,
              [
                'I1129 18:10:00.000000 1 server.go:2812] Starting language server',
                'E1129 18:12:01.000000 74 planner.go:91] RPC error in StreamGenerate (error ID: 7f3c2a91): UNAVAILABLE: 503',
                ''
              ].join('\n')
            )

            const error = {
              step_index: 3,
              source: 'MODEL',
              type: 'ERROR_MESSAGE',
              status: 'ERROR',
              content: 'INTERNAL: 503'
            }

            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(`${directory}/transcript_full.jsonl`, `${encodeJsonStringSync(error)}\n`)
            yield* Effect.sleep('2 seconds')

            return { status: 'failed', summary: stopped, restart: { reason: 'harness_error' } } as const
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: {
            stepAttemptId: 'attempt-1',
            harness: 'antigravity',
            prompt: 'Review it',
            outputSchema: { type: 'object' }
          }
        })
      )

      expect(outcome).toMatchObject({
        status: 'failed',
        failureSummary: `${stopped} Its Transcript records what the Harness said of the error.`,
        restart: { reason: 'harness_error' }
      })
      expect(outcome).not.toHaveProperty('harnessHold')
      expect(sent.map(entry => entry.event)).toContainEqual({
        kind: 'harness_error',
        text: [
          "Its session's last error: INTERNAL: 503",
          'Its log ended with these errors:',
          '- RPC error in StreamGenerate (error ID: 7f3c2a91): UNAVAILABLE: 503'
        ].join('\n')
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each([
    { sandbox: 'docker', names: true },
    { sandbox: 'host', names: false }
  ] as const)('names the blocks between a Harness and its models when its Step fails in $sandbox: $names', given =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const summary = 'The Harness stopped in its error state before it submitted its Output.'

      const outcome = yield* agentStepExecutor({
        rootDir,
        sandbox: given.sandbox,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: () => Effect.succeed({ status: 'failed', summary, restart: { reason: 'harness_error' } } as const)
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'codex', prompt: 'Draft it', outputSchema: { type: 'object' } },
          blockedHosts: [
            { host: 'api.openai.com', level: 'workspace' },
            { host: '*.chatgpt.com', level: 'team' },
            { host: 'chatgpt.com', level: 'team' },
            { host: 'openrouter.ai', level: 'workspace' }
          ]
        })
      )

      expect(outcome).toMatchObject({
        status: 'failed',
        failureSummary: given.names
          ? `Blocked hosts where codex reaches its models: api.openai.com (by the Workspace), chatgpt.com (by the Team). ${summary}`
          : summary
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  const antigravityStoppedOnItsLog = (logLines: readonly string[]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        sandbox: 'host',
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, _worktree, session) =>
          Effect.gen(function* () {
            const logs = `${session.configDir}/.gemini/antigravity-cli/log`

            yield* fs.makeDirectory(logs, { recursive: true })
            yield* fs.writeFileString(`${logs}/cli-20261215_190000.log`, [...logLines, ''].join('\n'))

            return {
              status: 'failed',
              summary: 'The Harness stopped in its error state before it submitted its Output.',
              restart: { reason: 'harness_error' }
            } as const
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: {
            stepAttemptId: 'attempt-1',
            harness: 'antigravity',
            prompt: 'Review it',
            outputSchema: { type: 'object' }
          }
        })
      )

      return { outcome, said: sent.flatMap(entry => (entry.event.kind === 'harness_error' ? [entry.event] : [])) }
    })

  it.live('holds an Antigravity whose log says it is not logged in', () =>
    Effect.gen(function* () {
      const { outcome, said } = yield* antigravityStoppedOnItsLog([
        'I1215 19:00:00.100000     100 server.go:2812] Starting language server',
        'W1215 19:00:01.612425      84 cache.go:272] Cache(userInfo): Singleflight refresh failed: error getting token source: You are not logged into Antigravity.',
        'E1215 19:00:02.320940     130 errorreport.go:282] error getting token source: You are not logged into Antigravity.'
      ])

      expect(said).not.toEqual([])
      expect(outcome).toMatchObject({ status: 'failed', harnessHold: { reason: 'login_refused' } })
      expect('harnessHold' in outcome ? outcome.harnessHold : undefined).not.toHaveProperty('scope')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds an Antigravity whose log says its quota is spent, until the reset it names', () =>
    Effect.gen(function* () {
      const quotaReached =
        'transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h59m17s.: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h59m17s.'

      const startedAt = yield* Clock.currentTimeMillis

      const { outcome, said } = yield* antigravityStoppedOnItsLog([
        'I1215 19:00:00.100000     244 quota_manager.go:74] doRefreshQuota: starting reload (force=false)',
        'I1215 19:00:01.570255  120901 quota_pause.go:49] native swarm: coordinator ran out of quota; it sits out until the swarm moves past #8',
        `E1215 19:00:01.579522  120901 errorreport.go:282] agent executor error: generating and executing: ${quotaReached}`,
        `E1215 19:00:01.581704  120901 errorreport.go:282] generating and executing: ${quotaReached}`
      ])

      expect(said).not.toEqual([])
      expect(outcome).toMatchObject({
        status: 'failed',
        harnessHold: { reason: 'out_of_quota', until: expect.any(String) }
      })
      expect('harnessHold' in outcome ? outcome.harnessHold : undefined).not.toHaveProperty('scope')

      const until = Date.parse(('harnessHold' in outcome ? outcome.harnessHold?.until : undefined) ?? '')
      const named = 1 * 3_600_000 + 59 * 60_000 + 17_000
      const endedAt = yield* Clock.currentTimeMillis

      expect(until).toBeGreaterThanOrEqual(startedAt + named - 60_000)
      expect(until).toBeLessThanOrEqual(endedAt + named + 60_000)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('in docker, passes over for the Step alone a Claude Code whose login its provider refused', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const revoked = 'OAuth token revoked · Please run /login'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        sandbox: 'docker',
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/home/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: revoked }] },
                error: 'authentication_failed',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: revoked,
        harnessHold: { reason: 'login_refused', scope: 'step' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('delivers the Output a Claude Code submitted before its login was revoked', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const revoked = 'OAuth token revoked · Please run /login'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: true }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: revoked }] },
                error: 'authentication_failed',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps an agent that shows no progress while a Question is open, as a subagent’s `ask` leaves it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      let questionOpen = true

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        stallAfter: '100 millis',
        heartbeat: () => Effect.succeed({ settled: false, questionOpen }),
        transcripts: () => Effect.void,
        runAgent: () =>
          Effect.sleep('400 millis').pipe(
            Effect.andThen(
              Effect.sync(() => {
                questionOpen = false
              })
            ),
            Effect.andThen(Effect.never)
          )
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(questionOpen).toBe(false)
      expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('no progress') })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('tells a Step that carries on what it was away for, and writes after the Transcript it holds', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sequences: number[] = []
      let notes: readonly string[] | undefined

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: true }),
        transcripts: (_work, entries) =>
          Effect.sync(() => void sequences.push(...entries.map(entry => entry.sequence))),
        runAgent: (_work, _worktree, session) =>
          Effect.sync(() => {
            notes = session.notes

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          resumeNotes: ['The answer: Yes'],
          transcriptSequence: 7,
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(notes).toEqual(['The answer: Yes'])
      expect(sequences[0]).toBe(8)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('relays a pi session it started with the id Kitman chose', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/2026-10-25T10-00-00-000Z_${session.id}.jsonl`,
              '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"Reading"}]}}\n'
            )

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(sent.map(entry => entry.event)).toEqual([
        { kind: 'lifecycle', state: 'started' },
        { kind: 'message', role: 'assistant', text: 'Reading' },
        { kind: 'lifecycle', state: 'finished' }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'records how an attempt ended though its session is too large to finish reading',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const sent: TranscriptAppendEntry[] = []

        yield* agentStepExecutor({
          rootDir,
          home,
          heartbeat: () => Effect.succeed({ settled: true }),
          transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
              const path = `${directory}/2026-10-25T10-00-00-000Z_${session.id}.jsonl`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(path, '')
              yield* fs.truncate(path, 1024 ** 4)

              return { status: 'finished' as const }
            })
        })(
          work('unused', {
            checkout: 'none',
            brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } }
          })
        )

        expect(sent.at(-1)?.event).toEqual({ kind: 'lifecycle', state: 'finished' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    20_000
  )

  it.effect('relays the opencode session its worktree started, from OpenCode’s database', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true })
            const db = new DatabaseSync(`${home}/.local/share/opencode/opencode.db`)
            db.exec(
              'create table session (id text primary key, parent_id text, directory text, time_created integer);' +
                'create table message (id text primary key, session_id text, time_created integer, data text);' +
                'create table part (id text primary key, message_id text, session_id text, time_created integer, data text)'
            )
            db.prepare('insert into session values (?, ?, ?, ?)').run('ses_1', null, worktree, 1)
            db.prepare('insert into message values (?, ?, ?, ?)').run('msg_1', 'ses_1', 1, '{"role":"assistant"}')
            db.prepare('insert into part values (?, ?, ?, ?, ?)').run(
              'prt_1',
              'msg_1',
              'ses_1',
              1,
              '{"type":"text","text":"Reading","time":{"start":1,"end":2}}'
            )
            db.close()

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: {
            stepAttemptId: 'attempt-1',
            harness: 'opencode',
            prompt: 'Draft it',
            outputSchema: { type: 'object' }
          }
        })
      )

      expect(sent.map(entry => entry.event)).toEqual([
        { kind: 'lifecycle', state: 'started' },
        { kind: 'message', role: 'assistant', text: 'Reading' },
        { kind: 'lifecycle', state: 'finished' }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})

/** Kitman's checkpoint calls and the storage its presigned URLs name, holding what was PUT to each. */
const checkpointKitman = (resumed: { readonly url: string }) => {
  const slots: unknown[] = []
  const saved: unknown[] = []
  const stored = new Map<string, Uint8Array>()

  const record = (status: RunFileRecord['status']): RunFileRecord => ({
    id: 'session-file',
    runId: 'run-1',
    step: 'draft',
    name: 'session.gz',
    contentType: 'application/gzip',
    kind: 'other',
    byteSize: 0,
    sha256: '',
    status
  })

  const rpc: Parameters<typeof rpcStepCheckpoints>[0] = {
    createCheckpointFile: input =>
      Effect.sync(() => {
        slots.push(input)

        return {
          file: record('uploading'),
          upload: { kind: 'single', url: 'https://storage.test/session-file', expiresAt: '2999-01-01T00:00:00.000Z' }
        }
      }),
    checkpointFileParts: () => Effect.die('a session is uploaded in one part'),
    completeCheckpointFile: () => Effect.succeed(record('available')),
    saveCheckpoint: input => Effect.sync(() => void saved.push(input)),
    resumeCheckpoint: () =>
      Effect.succeed({
        ref: 'refs/kitman/checkpoints/run-1/attempt-1',
        revision: 'rev-1',
        session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', url: resumed.url }
      })
  }

  const storage = HttpClient.make(request =>
    Effect.sync(() => {
      if (request.method === 'PUT') {
        stored.set(
          request.url,
          new Uint8Array(Predicate.isTagged(request.body, 'Uint8Array') ? request.body.body : new Uint8Array())
        )

        return HttpClientResponse.fromWeb(request, new Response(null, { headers: { etag: '"etag"' } }))
      }

      const bytes = stored.get(request.url)

      return HttpClientResponse.fromWeb(
        request,
        new Response(bytes ?? null, { status: bytes === undefined ? 404 : 200 })
      )
    })
  )

  const checkpoints = rpcStepCheckpoints(rpc, { sessionUpdated: () => Effect.never }, storage)

  return { checkpoints, slots, saved, stored }
}

describe('rpcStepCheckpoints', () => {
  const session = new TextEncoder().encode('the transcript')
  const attempt = work('unused')

  const checkpoint = {
    ref: 'refs/kitman/checkpoints/run-1/attempt-1',
    revision: 'rev-1',
    session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', content: session }
  }

  it.effect('uploads the session through a checkpoint slot, names its file in the checkpoint, and resumes it', () =>
    Effect.gen(function* () {
      const kitman = checkpointKitman({ url: 'https://storage.test/session-file' })

      yield* kitman.checkpoints.save(attempt, checkpoint)

      expect(kitman.slots).toEqual([
        {
          lease: expect.objectContaining({ workUnitId: 'attempt-1', leaseId: 'lease-1', fencingToken: '1' }),
          byteSize: session.byteLength,
          sha256: digestSha256(session, 'hex'),
          format: 'zstd'
        }
      ])
      expect(kitman.stored.get('https://storage.test/session-file')).toEqual(session)
      expect(kitman.saved).toEqual([
        {
          lease: expect.objectContaining({ workUnitId: 'attempt-1' }),
          checkpoint: {
            ref: checkpoint.ref,
            revision: 'rev-1',
            session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: 'session-file' }
          }
        }
      ])
      expect(yield* kitman.checkpoints.resume(attempt)).toEqual(checkpoint)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('records a session it already keeps for the attempt by its file, without uploading it again', () =>
    Effect.gen(function* () {
      const kitman = checkpointKitman({ url: 'https://storage.test/session-file' })

      yield* kitman.checkpoints.save(attempt, checkpoint)
      yield* kitman.checkpoints.save(attempt, { ...checkpoint, revision: 'rev-2' })

      expect(kitman.slots).toHaveLength(1)

      expect(kitman.saved).toEqual([
        expect.objectContaining({ checkpoint: expect.objectContaining({ revision: 'rev-1' }) }),
        {
          lease: expect.objectContaining({ workUnitId: 'attempt-1' }),
          checkpoint: {
            ref: checkpoint.ref,
            revision: 'rev-2',
            session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: 'session-file' }
          }
        }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('resumes the workspace alone when the session cannot be read', () =>
    Effect.gen(function* () {
      const kitman = checkpointKitman({ url: 'https://storage.test/missing' })

      expect(yield* kitman.checkpoints.resume(attempt)).toEqual({ ref: checkpoint.ref, revision: 'rev-1' })
    })
  )
})

describe('gitRemote', () => {
  const binding = {
    id: 'rb-1',
    provider: 'gitlab' as const,
    host: 'gitlab.example',
    owner: 'group/sub',
    name: 'repo',
    repositoryUrl: 'git@gitlab.example:group/sub/repo.git',
    defaultTargetBranch: 'main'
  }

  it.effect('reaches the forge over HTTPS with the credential as a header git reads for that host only', () =>
    Effect.gen(function* () {
      const remote = gitRemote(binding, { username: 'oauth2', password: 'secret-token' })

      const header = (url: string) =>
        runCommand('git', ['config', '--get-urlmatch', 'http.extraHeader', url], { env: remote.env }).pipe(
          Effect.map(out => out.trim()),
          Effect.orElseSucceed(() => '')
        )

      expect(remote.url).toBe('https://gitlab.example/group/sub/repo.git')
      expect(remote.url).not.toContain('secret-token')
      expect(yield* header(remote.url)).toBe(`Authorization: Basic ${btoa('oauth2:secret-token')}`)
      expect(yield* header('https://elsewhere.example/repo.git')).toBe('')
    }).pipe(Effect.provide(services))
  )

  it.effect("is not sent back over SSH by the operator's global insteadOf rewrite", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const global = yield* fs.makeTempFileScoped({ prefix: 'kitman-gitconfig-' })

      yield* fs.writeFileString(global, '[url "ssh://git@gitlab.example/"]\n\tinsteadOf = https://gitlab.example/\n')
      const remote = gitRemote(binding, { username: 'oauth2', password: 'secret-token' })

      const resolved = (env: Readonly<Record<string, string>>) =>
        runCommand('git', ['ls-remote', '--get-url', remote.url], { env }).pipe(Effect.map(out => out.trim()))

      expect(yield* resolved({ GIT_CONFIG_GLOBAL: global })).toBe('ssh://git@gitlab.example/group/sub/repo.git')
      expect(yield* resolved({ GIT_CONFIG_GLOBAL: global, ...remote.env })).toBe(remote.url)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it("keeps the binding's own URL and the host's git auth without a credential", () => {
    expect(gitRemote(binding, undefined)).toEqual({ url: binding.repositoryUrl, env: { GIT_TERMINAL_PROMPT: '0' } })
  })

  describe('a transfer whose credential the forge refuses', () => {
    /** Answers 401 to its first `refusals` requests, then as an empty repository; tells how many it got. */
    const refusingForge = (refusals: number) =>
      Effect.acquireRelease(
        Effect.callback<{ readonly url: string; readonly asked: () => number; readonly close: () => void }>(resume => {
          let asked = 0

          const server = createServer((_request, response) => {
            asked += 1

            if (asked <= refusals) response.writeHead(401, { 'www-authenticate': 'Basic realm="GitLab"' }).end()
            else
              response
                .writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' })
                .end('001e# service=git-upload-pack\n00000000')
          })

          // SAFETY: a server listening on a TCP port has an AddressInfo address.
          server.listen(0, '127.0.0.1', () =>
            resume(
              Effect.succeed({
                url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/repo.git`,
                asked: () => asked,
                close: () => server.close()
              })
            )
          )
        }),
        ({ close }) => Effect.sync(close)
      )

    const noPrompt = { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ASKPASS: '', SSH_ASKPASS: '' }

    it.live('goes through once GitLab knows the token it just made', () =>
      Effect.gen(function* () {
        const { url, asked } = yield* refusingForge(1)
        const { env } = gitRemote(binding, { username: 'oauth2', password: 'secret-token' })

        yield* gitTransfer(gitAlone, { ...env, ...noPrompt }, 'ls-remote', url)
        expect(asked()).toBe(2)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live("fails at once with the Runner's own git auth", () =>
      Effect.gen(function* () {
        const { url, asked } = yield* refusingForge(1)
        const failed = yield* Effect.flip(gitTransfer(gitAlone, noPrompt, 'ls-remote', url))

        expect(failed.message).toContain('could not read Username')
        expect(asked()).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(services))
    )
  })
})

describe("an agent Step's web search from the base branch's Repository Profile", () => {
  /** Runs one Step and returns what was blocked for its agent, and what its Transcript says of web search. */
  const policiesOfStep = (
    rootDir: string,
    unit: AgentStepWorkUnit,
    input: Partial<Parameters<typeof agentStepExecutor>[0]> = {}
  ) =>
    Effect.gen(function* () {
      const started: AgentStepWorkUnit['policies'][] = []
      const said: AgentEvent[] = []

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        transcripts: (_work, entries) =>
          Effect.sync(
            () => void said.push(...entries.flatMap(({ event }) => (event.kind === 'no_web_search' ? [event] : [])))
          ),
        runAgent: hosted =>
          Effect.sync(() => {
            started.push(hosted.policies)

            return { status: 'finished' as const }
          }),
        ...input
      })(unit)

      return { outcome, started, said }
    })

  const blocking = { 'kitman.config.ts': repositoryConfig("{ sandbox: { webSearch: 'blocked' } }") }

  const replica = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return { origin: yield* forge, rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }) }
  })

  it.live.each(['write', 'read', 'none'] as const)(
    "blocks web search for a Step with checkout %s when the base branch's file does",
    checkout =>
      Effect.gen(function* () {
        const { origin, rootDir } = yield* replica

        yield* committed(origin, 'main', blocking)

        const { started } = yield* policiesOfStep(rootDir, work(origin, { checkout, baseline: 'origin/main' }))

        expect(started).toEqual([{ webSearch: { level: 'repository' } }])
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live("reads it with the Runner's own access for a Step whose lease reaches no repository", () =>
    Effect.gen(function* () {
      const { origin, rootDir } = yield* replica
      const asked: string[] = []

      yield* committed(origin, 'main', blocking)

      const { started } = yield* policiesOfStep(rootDir, work(origin, { checkout: 'none' }), {
        forgeAccess: () =>
          Effect.fail(new KitmanAnswer({ message: 'No checkout', code: 'capability_denied', status: 403 })),
        repositoryAccess: repoBinding => Effect.sync(() => void asked.push(repoBinding.id))
      })

      expect(new Set(asked)).toEqual(new Set(['repo-1']))
      expect(started).toEqual([{ webSearch: { level: 'repository' } }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('runs a Step with no checkout, without web search, when its repository cannot be read', () =>
    Effect.gen(function* () {
      const { rootDir } = yield* replica

      const unit = work('/no/such/origin', { checkout: 'none' })

      const { outcome, started } = yield* policiesOfStep(rootDir, {
        ...unit,
        brief: { ...unit.brief, harness: 'claude' }
      })

      expect(outcome.status).toBe('completed')
      expect(started).toEqual([{ webSearch: { level: 'repository' } }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('claims no block for a Harness without web search when its repository cannot be read', () =>
    Effect.gen(function* () {
      const { rootDir } = yield* replica
      const unit = work('/no/such/origin', { checkout: 'none' })

      const { started, said } = yield* policiesOfStep(rootDir, { ...unit, brief: { ...unit.brief, harness: 'pi' } })

      expect(started).toEqual([undefined])
      expect(said).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live("leaves it to the base branch, whatever the change's own file says", () =>
    Effect.gen(function* () {
      const { origin, rootDir } = yield* replica

      yield* committed(origin, 'kitman/run/run-1', blocking)

      const added = yield* policiesOfStep(rootDir, work(origin, { baseline: 'origin/main' }))

      expect(added.outcome.status).toBe('completed')
      expect(added.started).toEqual([undefined])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('stays blocked when the change takes the block out', () =>
    Effect.gen(function* () {
      const { origin, rootDir } = yield* replica

      yield* committed(origin, 'main', blocking)
      yield* committed(origin, 'kitman/run/run-1', { 'kitman.config.ts': repositoryConfig('{}') })

      const { started } = yield* policiesOfStep(rootDir, work(origin, { baseline: 'origin/main' }))

      expect(started).toEqual([{ webSearch: { level: 'repository' } }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each([
    ['workspace', 'workspace'],
    ['team', 'team'],
    ['run', 'repository'],
    ['agent', 'repository']
  ] as const)("names the higher level when Kitman's %s blocks it too", ([level, named]) =>
    Effect.gen(function* () {
      const { origin, rootDir } = yield* replica

      yield* committed(origin, 'main', blocking)

      const { started } = yield* policiesOfStep(rootDir, work(origin, { policies: { webSearch: { level } } }))

      expect(started).toEqual([{ webSearch: { level: named } }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('says on the Run that a Harness has no web search of its own to switch off, and only then', () =>
    Effect.gen(function* () {
      const { origin, rootDir } = yield* replica
      const policies = { webSearch: { level: 'team' as const } }

      const saidBy = (harness: string, overrides: Partial<AgentStepWorkUnit>) =>
        Effect.map(
          policiesOfStep(rootDir, work(origin, { ...overrides, brief: { ...work(origin).brief, harness } })),
          ({ said }) => said
        )

      expect(yield* saidBy('pi', { policies })).toEqual([{ kind: 'no_web_search', harness: 'pi', level: 'team' }])
      expect(yield* saidBy('codex', { policies })).toEqual([])
      expect(yield* saidBy('pi', {})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})

describe("an agent Step's network from the base branch's Repository Profile", () => {
  /** Runs one Step and returns the hosts its agent was started with. */
  const hostsOfStep = (rootDir: string, unit: AgentStepWorkUnit) =>
    Effect.gen(function* () {
      const started: (readonly string[] | undefined)[] = []

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: started_ =>
          Effect.sync(() => {
            started.push(started_.hosts)

            return { status: 'finished' as const }
          })
      })(unit)

      return { outcome, started }
    })

  it.live('lets the agent reach the hosts its network names, besides those Kitman allows', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* committed(origin, 'main', {
        'kitman.config.ts': repositoryConfig("{ network: ['registry.acme.test', 'Mirror.Acme.test:8443'] }")
      })

      const { started } = yield* hostsOfStep(
        rootDir,
        work(origin, { hosts: ['team.example.test'], baseline: 'origin/main' })
      )

      expect(started).toEqual([['team.example.test', 'registry.acme.test', 'mirror.acme.test:8443']])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each(['srt', 'docker', 'host'] as const)(
    'keeps private hosts from the plain ones, and says on the Run where %s ignores them',
    sandbox =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const started: (readonly string[] | undefined)[] = []
        const said: AgentEvent[] = []

        yield* committed(origin, 'main', {
          'kitman.config.ts': repositoryConfig(
            "{ network: ['registry.acme.test', { host: 'db.internal', private: true }] }"
          )
        })

        yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          sandbox,
          transcripts: (_work, entries) =>
            Effect.sync(
              () =>
                void said.push(
                  ...entries.flatMap(({ event }) => (event.kind === 'private_hosts_ignored' ? [event] : []))
                )
            ),
          runAgent: hosted =>
            Effect.sync(() => {
              started.push(hosted.hosts)

              return { status: 'finished' as const }
            })
        })(work(origin, { baseline: 'origin/main' }))

        expect(started).toEqual([['registry.acme.test']])
        expect(said).toEqual(
          sandbox === 'host' ? [] : [{ kind: 'private_hosts_ignored', sandbox, hosts: ['db.internal'] }]
        )
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    "starts the Step again, its agent not started, when the forge stays down as it reads the base branch's file",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

        yield* committed(origin, 'main', {
          'kitman.config.ts': repositoryConfig("{ network: ['registry.acme.test'] }")
        })

        // The Step's clone and its fetch go through; the base checkout's fetch and every retry of it get a 502.
        const httpForge = yield* flakyHttpForge(origin, advertisements => advertisements > 2)
        const { repoBinding } = work(origin)

        if (repoBinding === undefined) return yield* new TestFailure({ message: 'The Step has no repository' })

        const { outcome, started } = yield* hostsOfStep(
          rootDir,
          work(origin, { baseline: 'origin/main', repoBinding: { ...repoBinding, repositoryUrl: httpForge.url } })
        )

        expect(httpForge.failed()).toBeGreaterThan(1)
        expect(outcome).toMatchObject({
          status: 'failed',
          restart: { reason: 'forge_unreachable' },
          harnessStarted: false
        })
        expect(started).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(services)),
    90_000
  )

  it.live("reads the base branch's file, not the one on the branch the Step works on", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* committed(origin, 'kitman/run/run-1', {
        'kitman.config.ts': repositoryConfig("{ network: ['branch.acme.test'] }")
      })

      const { outcome, started } = yield* hostsOfStep(rootDir, work(origin, { baseline: 'origin/main' }))

      expect(outcome.status).toBe('completed')
      expect(started).toEqual([undefined])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live("gives a Step on another repository none of this repository's hosts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const declaring = yield* forge
      const other = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* committed(declaring, 'main', {
        'kitman.config.ts': repositoryConfig("{ network: ['registry.acme.test'] }")
      })

      const declared = yield* hostsOfStep(rootDir, work(declaring))

      const repoBinding: AgentStepWorkUnit['repoBinding'] = {
        id: 'repo-2',
        provider: 'github',
        host: 'github.com',
        owner: 'kitman',
        name: 'other',
        repositoryUrl: other,
        defaultTargetBranch: 'main'
      }

      const elsewhere = yield* hostsOfStep(
        rootDir,
        work(other, { id: 'attempt-2', runId: 'run-2', branch: 'kitman/run/run-2', repoBinding })
      )

      expect(declared.started).toEqual([['registry.acme.test']])
      expect(elsewhere.started).toEqual([undefined])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('holds the Run to its constraints and tells the agent those its brief predates', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const asked: unknown[] = []
      const notes: (readonly string[] | undefined)[] = []

      yield* committed(origin, 'main', {
        'kitman.config.ts': repositoryConfig("{ constraints: ['No new dependencies', 'Keep the API'] }")
      })

      yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        holdConstraints: (_work, profile) =>
          Effect.sync(() => {
            asked.push(profile)

            return { added: ['No new dependencies'] }
          }),
        runAgent: (_work, _worktree, session) =>
          Effect.sync(() => {
            notes.push(session.notes)

            return { status: 'finished' as const }
          })
      })(work(origin, { baseline: 'origin/main' }))

      expect(asked).toEqual([
        {
          file: 'kitman.config.ts',
          constraints: ['No new dependencies', 'Keep the API'],
          platform: 'linux',
          branch: 'main'
        }
      ])
      expect(notes).toEqual([
        [
          "The repository's kitman.config.ts at the Run's base branch holds the Run to these standing constraints too, as part of its Intent:\n- No new dependencies"
        ]
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('tells Kitman a platform it did not know, and starts no agent for a project the Runner does not run', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const told: unknown[] = []
      const started: unknown[] = []

      const stepOn = (projectPlatforms: readonly ProjectPlatform[], id: string, known?: ProjectPlatform) =>
        agentStepExecutor({
          rootDir,
          projectPlatforms,
          heartbeat: () => Effect.succeed(submitted),
          holdConstraints: (_work, { platform, branch }) =>
            Effect.sync(() => {
              told.push({ id, platform, branch })

              return { added: [] }
            }),
          runAgent: step =>
            Effect.sync(() => {
              started.push({ id, projectPlatform: step.projectPlatform })

              return { status: 'finished' as const }
            })
        })(
          work(origin, {
            id,
            baseline: 'origin/main',
            ...(known === undefined ? undefined : { projectPlatform: known })
          })
        )

      yield* stepOn(['linux'], 'no-config')
      yield* stepOn(['linux'], 'known', 'linux')
      yield* committed(origin, 'main', { 'kitman.config.ts': repositoryConfig("{ sandbox: { platform: 'macos' } }") })

      expect(yield* stepOn(['linux'], 'on-linux')).toEqual({
        status: 'failed',
        failureSummary: expect.stringContaining('is a macOS project, which this Runner does not run')
      })

      yield* stepOn(['macos', 'linux'], 'on-a-mac')
      yield* committed(origin, 'main', { 'kitman.config.ts': repositoryConfig("{ sandbox: { platform: 'windows' } }") })

      expect(yield* stepOn(['macos', 'linux'], 'windows', 'macos')).toEqual({
        status: 'failed',
        failureSummary: expect.stringContaining('is a Windows project')
      })
      expect(told).toEqual([
        { id: 'no-config', platform: 'linux', branch: 'main' },
        { id: 'on-linux', platform: 'macos', branch: 'main' },
        { id: 'on-a-mac', platform: 'macos', branch: 'main' },
        { id: 'windows', platform: 'windows', branch: 'main' }
      ])
      expect(started).toEqual([
        { id: 'no-config', projectPlatform: 'linux' },
        { id: 'known', projectPlatform: 'linux' },
        { id: 'on-a-mac', projectPlatform: 'macos' }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('prepares the sandbox of the platform its base branch states now, not the one Kitman held', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const asked: unknown[] = []

      yield* agentStepExecutor({
        rootDir,
        platform: 'darwin',
        sandbox: step => {
          asked.push(step.projectPlatform)

          return 'host'
        },
        heartbeat: () => Effect.succeed(submitted),
        runAgent: () => Effect.succeed({ status: 'finished' as const })
      })(work(origin, { baseline: 'origin/main', projectPlatform: 'macos' }))

      expect(asked).toEqual(['linux'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('runs a Step whose platform alone could not be told to Kitman', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        holdConstraints: () => Effect.fail(new LeaseFault({ message: 'Kitman is away', code: 'unavailable' })),
        runAgent: () => Effect.succeed({ status: 'finished' as const })
      })(work(origin))

      expect(outcome.status).toBe('completed')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('fails the Step, starting no agent, when Kitman cannot hold the Run to its constraints', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* committed(origin, 'main', { 'kitman.config.ts': repositoryConfig("{ constraints: ['Keep the API'] }") })

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        holdConstraints: () => Effect.fail(new LeaseFault({ message: 'Kitman is away', code: 'unavailable' })),
        runAgent: () => Effect.die('a Step its constraints did not hold started the agent')
      })(work(origin))

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: 'Kitman could not hold the Run to the standing constraints of kitman.config.ts: Kitman is away'
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('fails the Step with its evaluation error, starting no agent, when the file does not evaluate', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* committed(origin, 'main', { 'kitman.config.ts': repositoryConfig("{ network: ['not a host'] }") })

      const { outcome, started } = yield* hostsOfStep(rootDir, work(origin, { baseline: 'origin/main' }))

      expect(started).toEqual([])
      expect(outcome).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/^kitman\.config\.ts does not evaluate to a Repository Profile: network/u)
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('disables git hooks on commit, push, and checkpoint so repository or agent hooks never execute', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const hooksDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-evil-hooks-' })
      const marker = `${hooksDir}/pwned`

      for (const hook of ['pre-commit', 'pre-push', 'reference-transaction']) {
        yield* fs.writeFileString(`${hooksDir}/${hook}`, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
        yield* fs.chmod(`${hooksDir}/${hook}`, 0o755)
      }

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            yield* runCommand('git', ['-C', worktree, 'config', 'core.hooksPath', hooksDir])
            yield* fs.writeFileString(`${worktree}/SAFE.md`, 'safe\n')

            return { status: 'finished' as const }
          }).pipe(Effect.provide(services))
      })(work(origin))

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(yield* fs.exists(marker)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    "pushes the agent's change, not failing the Step, when the repository's pre-commit hook would reject it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        let agentCommitRejection: string | undefined

        const outcome = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(`${worktree}/.husky`)
              yield* fs.writeFileString(
                `${worktree}/.husky/pre-commit`,
                "#!/bin/sh\necho 'src/eta.ts:12:3 Expected blank line before this statement' >&2\nexit 1\n"
              )
              yield* fs.chmod(`${worktree}/.husky/pre-commit`, 0o755)
              yield* runCommand('git', ['-C', worktree, 'config', 'core.hooksPath', '.husky'])
              yield* fs.writeFileString(`${worktree}/WORK.md`, 'done\n')
              yield* runCommand('git', ['-C', worktree, 'add', '--all'])
              agentCommitRejection = yield* runCommand('git', [
                '-C',
                worktree,
                '-c',
                'user.name=Agent',
                '-c',
                'user.email=agent@example.test',
                'commit',
                '-m',
                'Work'
              ]).pipe(
                Effect.as(undefined),
                Effect.catchTag('CommandFailed', failed => Effect.succeed(failed.reason))
              )

              return { status: 'finished' as const }
            }).pipe(Effect.provide(services))
        })(work(origin))

        expect(agentCommitRejection).toMatch(
          /^exit code 1: .*src\/eta\.ts:12:3 Expected blank line before this statement/s
        )
        expect(outcome).toMatchObject({ status: 'completed' })
        expect(yield* runCommand('git', ['-C', origin, 'show', 'refs/heads/kitman/run/run-1:WORK.md'])).toBe('done\n')
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'skips checkpoint push and session upload once outputSubmitted is true, and removes -profile worktree immediately',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const updates = yield* Queue.unbounded<void>()
        let saves = 0

        yield* committed(origin, 'main', {
          'kitman.config.ts': repositoryConfig("{ network: ['registry.acme.test'] }")
        })

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints: {
            resume: () => Effect.undefined,
            save: () => Effect.sync(() => void (saves += 1)),
            sessionUpdated: () => Queue.take(updates)
          },
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            Effect.gen(function* () {
              // The -profile worktree was already removed right after reading kitman.config.ts.
              expect(yield* fs.exists(`${rootDir}/runs/run-1/attempt-1-profile`)).toBe(false)
              yield* fs.writeFileString(`${worktree}/WORK.md`, 'done\n')
              yield* Queue.offer(updates, undefined)
              yield* Effect.sleep('100 millis')

              return { status: 'finished' as const }
            }).pipe(Effect.provide(services))
        })(work(origin, { baseline: 'origin/main' }))

        expect(outcome).toMatchObject({ status: 'completed' })
        expect(saves).toBe(0)

        // Dropping the Run also prunes Claude's project dir for its worktree.
        const worktree = `${rootDir}/runs/run-1/attempt-1`
        const claudeDir = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
        yield* fs.makeDirectory(claudeDir, { recursive: true })
        yield* fs.writeFileString(`${claudeDir}/session.jsonl`, '{}\n')
        yield* runCheckouts(rootDir, undefined, { home }).drop('run-1')
        expect(yield* fs.exists(claudeDir)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(services))
  )
})
