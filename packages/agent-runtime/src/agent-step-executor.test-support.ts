import * as BunServices from '@effect/platform-bun/BunServices'
import { type AgentStepWorkUnit, type WorkUnitHeartbeatResult } from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Queue from 'effect/Queue'
import * as Schedule from 'effect/Schedule'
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
    runAgent: (unit, worktree, session, steered, refused, launched) =>
      Effect.andThen(launched, input.runAgent(unit, worktree, session, steered, refused, launched))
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
