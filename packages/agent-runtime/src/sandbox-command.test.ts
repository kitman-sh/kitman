import type { AgentStepWorkUnit } from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import { harnessAdapter } from './harness-adapters'
import { agentStepSandboxPolicy } from './herdr-executor'
import { stepSandboxPolicy } from './agent-step-attempt'
import { agentStepExecutor } from './agent-step-executor'
import { runCommand } from './command'
import { runSandboxCommand } from './sandbox-command'
import { commandHostProbe, probeSandboxHost } from './sandbox-host'
import { renewOpenCodeLogin } from './opencode-login'

const work = (runId: string): AgentStepWorkUnit => ({
  kind: 'agent_step',
  resourceClass: 'io',
  workspaceId: 'workspace-1',
  id: `attempt-${runId}`,
  runId,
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
  brief: { stepAttemptId: `attempt-${runId}`, harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } },
  stepCredential: 'credential',
  checkout: 'read',
  repoBinding: {
    id: 'repo-1',
    provider: 'github',
    host: 'github.com',
    owner: 'kitman',
    name: 'demo',
    repositoryUrl: 'https://github.com/kitman/demo.git',
    defaultTargetBranch: 'main'
  }
})

describe('runSandboxCommand in srt', () => {
  it.live(
    'reads its own checkout and its clone, and not another Run’s checkout, the bundle cache or the auth store',
    ctx =>
      Effect.gen(function* () {
        const host = yield* probeSandboxHost(yield* commandHostProbe)

        if (!host.backends.includes('srt')) return ctx.skip()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-srt-probe-' })
        const workRoot = path.join(root, 'work', '.kitman')

        const runner = {
          workRoot,
          bundleCache: path.join(root, 'bundles'),
          kitmanConfigDir: path.join(root, 'config', 'kitman'),
          authStore: path.join(root, 'config', 'kitman', 'auth.json')
        }

        const files = {
          own: path.join(workRoot, 'runs', 'run-a', 'attempt-run-a', 'own.txt'),
          clone: path.join(workRoot, 'repos', 'repo-1', 'clone.txt'),
          other: path.join(workRoot, 'runs', 'run-b', 'attempt-run-b', 'other.txt'),
          bundle: path.join(runner.bundleCache, 'digest.js'),
          auth: runner.authStore
        }

        for (const file of Object.values(files)) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true })
          yield* fs.writeFileString(file, 'readable')
        }

        const workspace = path.dirname(files.own)
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
        const adapter = harnessAdapter('pi')

        if (adapter === undefined) throw new Error('pi has an adapter row')

        const policy = stepSandboxPolicy({
          policy: agentStepSandboxPolicy(work('run-a'), 'https://kitman.test', runner, 'srt'),
          adapter,
          workspace,
          configDir,
          environment: {}
        })

        const read = (file: string) =>
          runSandboxCommand({
            backend: 'srt',
            policy,
            command: { argv: ['cat', file], cwd: workspace, env: {}, timeout: '1 minute' }
          })

        expect(yield* read(files.own)).toEqual({ exitCode: 0, output: 'readable' })
        expect(yield* read(files.clone)).toEqual({ exitCode: 0, output: 'readable' })

        for (const denied of [files.other, files.bundle, files.auth]) expect((yield* read(denied)).exitCode).not.toBe(0)
      }).pipe(Effect.provide(BunServices.layer)),
    120_000
  )

  it.live(
    'cannot read an OpenCode 2.x login the Runner renews while OpenCode imports it',
    ctx =>
      Effect.gen(function* () {
        const host = yield* probeSandboxHost(yield* commandHostProbe)

        if (!host.backends.includes('srt')) return ctx.skip()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-srt-renewal-' })
        const home = path.join(root, 'home')
        const data = path.join(home, '.local', 'share', 'opencode')
        const workRoot = path.join(root, 'work', '.kitman')
        const workspace = path.join(workRoot, 'runs', 'run-a', 'attempt-run-a')
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
        const importing = path.join(root, 'importing')
        const imported = path.join(root, 'imported')
        const binary = path.join(root, 'opencode')

        yield* fs.makeDirectory(data, { recursive: true })
        yield* fs.makeDirectory(workspace, { recursive: true })
        yield* fs.writeFileString(path.join(data, 'opencode.db'), '')
        yield* fs.writeFileString(
          path.join(root, 'stored.json'),
          encodeUnknownJsonStringSync([
            {
              id: 'cred_console',
              integrationID: 'opencode',
              active: true,
              value: { type: 'oauth', access: 'expired', refresh: 'r', expires: 1, metadata: {} }
            }
          ])
        )
        // Stands in for OpenCode 2.x, holding its import open until the sandbox has tried the file.
        yield* fs.writeFileString(
          binary,
          [
            '#!/bin/sh',
            `[ "$1 $2" = "auth export" ] && cat '${root}/stored.json'`,
            `if [ "$1 $2" = "auth import" ]; then echo "$3" > '${importing}'; i=0; while [ ! -e '${imported}' ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done; fi`,
            'exit 0'
          ].join('\n')
        )
        yield* fs.chmod(binary, 0o755)

        const console = HttpClient.make(request =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ access_token: 'PLANTED-fresh', refresh_token: 'PLANTED-rotated', expires_in: 3600 })
            )
          )
        )

        const renewal = yield* renewOpenCodeLogin(binary, path.join(data, 'auth.json'), 'opencode').pipe(
          Effect.provideService(HttpClient.HttpClient, console),
          Effect.forkScoped
        )

        while (!(yield* fs.exists(importing))) yield* Effect.sleep('50 millis')
        const file = (yield* fs.readFileString(importing)).trim()

        expect(yield* fs.readFileString(file)).toContain('PLANTED-rotated')

        const adapter = harnessAdapter('opencode')

        if (adapter === undefined) throw new Error('opencode has an adapter row')

        const runner = {
          workRoot,
          bundleCache: path.join(root, 'bundles'),
          kitmanConfigDir: path.join(root, 'config', 'kitman'),
          authStore: path.join(root, 'config', 'kitman', 'auth.json')
        }

        const read = yield* runSandboxCommand({
          backend: 'srt',
          policy: stepSandboxPolicy({
            policy: agentStepSandboxPolicy(work('run-a'), 'https://kitman.test', runner, 'srt'),
            adapter,
            workspace,
            configDir,
            environment: {}
          }),
          // The operator's home, which the policy's `~` names.
          command: { argv: ['cat', file], cwd: workspace, env: { HOME: home }, timeout: '1 minute' }
        })

        yield* fs.writeFileString(imported, '')
        yield* Fiber.join(renewal)

        expect(read.exitCode).not.toBe(0)
        expect(read.output).not.toContain('PLANTED')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    120_000
  )

  it.live(
    'lets a Build merge a target that moved on: the Runner merges, and the agent settles the conflict in srt',
    ctx =>
      Effect.gen(function* () {
        const host = yield* probeSandboxHost(yield* commandHostProbe)

        if (!host.backends.includes('srt')) return ctx.skip()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-srt-merge-' })
        const workRoot = path.join(root, 'work', '.kitman')
        const origin = path.join(root, 'origin')
        const seed = path.join(root, 'seed')

        const git = (cwd: string, ...args: string[]) =>
          runCommand('git', ['-C', cwd, '-c', 'user.name=Person', '-c', 'user.email=person@test.invalid', ...args])

        const commit = (file: string, content: string, message: string) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(path.join(seed, file), content)
            yield* git(seed, 'add', file)
            yield* git(seed, 'commit', '--quiet', '-m', message)
          })

        yield* runCommand('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin])
        yield* runCommand('git', ['init', '--quiet', '--initial-branch=main', seed])
        yield* commit('notes.txt', 'base\n', 'base')
        yield* git(seed, 'push', '--quiet', origin, 'main')

        // The Run's branch changed notes.txt, and main has changed it since.
        yield* git(seed, 'checkout', '--quiet', '-b', 'kitman/run/run-a')
        yield* commit('notes.txt', 'build\n', 'build')
        yield* git(seed, 'push', '--quiet', origin, 'kitman/run/run-a')
        const branchHead = (yield* git(seed, 'rev-parse', 'HEAD')).trim()
        yield* git(seed, 'checkout', '--quiet', 'main')
        yield* commit('notes.txt', 'target\n', 'target')
        yield* git(seed, 'push', '--quiet', origin, 'main')
        const main = (yield* git(seed, 'rev-parse', 'HEAD')).trim()

        const runner = {
          workRoot,
          bundleCache: path.join(root, 'bundles'),
          kitmanConfigDir: path.join(root, 'config', 'kitman'),
          authStore: path.join(root, 'config', 'kitman', 'auth.json')
        }

        const base = work('run-a')

        if (base.repoBinding === undefined) return yield* Effect.die('the Step has a repository')

        const build: AgentStepWorkUnit = {
          ...base,
          stepKey: 'sync:1',
          checkout: 'write',
          repoBinding: { ...base.repoBinding, repositoryUrl: origin },
          branch: 'kitman/run/run-a',
          baseRevision: branchHead,
          mergeTarget: 'main'
        }

        const adapter = harnessAdapter('pi')

        if (adapter === undefined) return yield* Effect.die('pi has an adapter row')
        const inSrt: string[] = []

        // The agent's own git has no identity and cannot write the git directory, so it only settles the file.
        const settle = [
          'git status --short',
          'grep -q "^<<<<<<< " notes.txt',
          "printf 'build and target\\n' > notes.txt",
          'if touch "$(git rev-parse --git-dir)/planted"; then echo wrote-git-dir; fi'
        ].join(' && ')

        const result = yield* agentStepExecutor({
          rootDir: workRoot,
          heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: true, outputMerged: true }),
          runAgent: (stepWork, worktree, session) =>
            Effect.gen(function* () {
              const configDir = session.configDir

              if (configDir === undefined)
                return yield* Effect.die('the executor gives every attempt a config directory')

              const ran = yield* runSandboxCommand({
                backend: 'srt',
                policy: stepSandboxPolicy({
                  policy: agentStepSandboxPolicy(stepWork, 'https://kitman.test', runner, 'srt'),
                  adapter,
                  workspace: worktree,
                  configDir,
                  environment: {}
                }),
                command: { argv: ['sh', '-c', settle], cwd: worktree, env: {}, timeout: '1 minute' }
              })

              inSrt.push(`${ran.exitCode}: ${ran.output}`)

              return { status: 'finished' as const }
            }).pipe(Effect.provide(BunServices.layer), Effect.orDie)
        })(build)

        expect(inSrt).toHaveLength(1)
        expect(inSrt[0]).toMatch(/^0: /)
        expect(inSrt[0]).not.toContain('wrote-git-dir')
        expect(result).toMatchObject({ status: 'completed' })

        const pushed = (yield* git(origin, 'rev-parse', 'refs/heads/kitman/run/run-a')).trim()

        expect((yield* git(origin, 'rev-list', '--parents', '-n', '1', pushed)).trim().split(' ').slice(1)).toEqual([
          branchHead,
          main
        ])
        expect(yield* git(origin, 'show', `${pushed}:notes.txt`)).toBe('build and target\n')
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(Compression.layer, BunServices.layer))),
    120_000
  )
})
