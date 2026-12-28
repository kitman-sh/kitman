import { toIso } from '@kitman/core/time'
import { type RunnerSignal, RunSettled, UpdateAvailable, WorkAvailable } from '@kitman/live/rpc/runner'
import { encodeJsonStringSync } from '@kitman/core/json'
import {
  type AgentEvent,
  type AgentStepWorkUnit,
  type ProjectPlatform,
  type RunFileRecord,
  type WorkUnitHeartbeatResult
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { describe, expect, it } from '@effect/vitest'
import { Compression } from '@kitman/core/compression'
import { TestFailure } from '@kitman/core/test-failure'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type { PlatformError } from 'effect/PlatformError'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Predicate from 'effect/Predicate'
import * as Queue from 'effect/Queue'
import * as Schedule from 'effect/Schedule'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  type AfterMergeRun,
  type AgentStepRun,
  gitRemote,
  gitTransfer,
  listenForSignals,
  repositoryClone,
  rpcStepCheckpoints,
  runCheckouts,
  type StepSession
} from './agent-step-executor'
import { gitAlone } from './checkout-git'
import { runCommand } from './command'
import { AfterMergeUnrun } from './verification-executor'
import { repositoryUrl } from './repo-materializer'
import { makeReplicaSignals } from './runner-replica'
import { workspaceRetention } from './workspace-retention'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- git http-backend is a CGI program a plain HTTP server runs
import { spawn } from 'node:child_process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  agentStepExecutor,
  committed,
  forge,
  kitman,
  KitmanAnswer,
  LeaseFault,
  repositoryConfig,
  services,
  signOffs,
  submitted,
  work
} from './agent-step-executor.test-support'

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
