import { describe, expect, it } from '@effect/vitest'
import { CodeModeOperationDescriptors } from '@kitman/mcp'
import { KitmanClient } from '@kitman-sh/sdk'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import { missingGeneratedContracts, publicOperationDescriptorByName } from '@kitman-sh/sdk/operations'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { Git } from './repo-binding-setup'
import { cliTest, fakeFetch, withFetch } from './test-support'

/** Every Run operation, and the CLI command that performs it. Later tickets add theirs here. */
const runOperations = [
  { operation: 'startRun', cli: ['run', 'start', 'hello', 'x'] },
  { operation: 'showRun', cli: ['run', 'show', 'run-1'] },
  { operation: 'listRuns', cli: ['run', 'list'] },
  { operation: 'waitRun', cli: ['run', 'wait', 'run-1'] },
  { operation: 'answerRun', cli: ['run', 'answer', 'run-1', 'yes'] },
  { operation: 'steerRun', cli: ['run', 'steer', 'run-1', 'keep', 'going'] },
  { operation: 'stopRun', cli: ['run', 'stop', 'run-1'] },
  { operation: 'resumeRun', cli: ['run', 'resume', 'run-1'] },
  { operation: 'closeRun', cli: ['run', 'close', 'run-1', '--abandoned'] },
  { operation: 'listRunActions', cli: ['run', 'actions', 'run-1'] },
  { operation: 'listRunChildren', cli: ['run', 'children', 'run-1'] },
  { operation: 'takeRunAction', cli: ['run', 'action', 'run-1', 'stop'] }
] as const

/** Every Inbox operation, and the CLI command that performs it. */
const inboxOperations = [
  { operation: 'listInbox', namespace: 'inbox', cli: ['inbox'] },
  { operation: 'inboxCounts', namespace: 'inbox' },
  { operation: 'showMyTeams', namespace: 'inbox', cli: ['inbox', 'my-teams'] },
  { operation: 'showReviewQueue', namespace: 'inbox' },
  { operation: 'markInboxRead', namespace: 'inbox', cli: ['inbox', 'read', 'run:run-1'] },
  { operation: 'markInboxUnread', namespace: 'inbox', cli: ['inbox', 'unread', 'run:run-1'] },
  { operation: 'markInboxDone', namespace: 'inbox', cli: ['inbox', 'done', 'task:task-1'] },
  { operation: 'markInboxUndone', namespace: 'inbox', cli: ['inbox', 'undone', 'task:task-1'] },
  {
    operation: 'snoozeInbox',
    namespace: 'inbox',
    cli: ['inbox', 'snooze', 'proposal:proposal-1', '--until', '2026-10-16T09:00:00Z']
  },
  { operation: 'unsnoozeInbox', namespace: 'inbox', cli: ['inbox', 'unsnooze', 'task:task-1'] },
  { operation: 'unsubscribeFromTasks', namespace: 'inbox', cli: ['inbox', 'unsubscribe', 'task-1'] }
] as const

/** Every Loop and Agent reading operation, and the CLI command that performs it. */
const catalogOperations = [
  { operation: 'listProgramLoops', namespace: 'loops', cli: ['loop', 'list'] },
  { operation: 'showProgramLoop', namespace: 'loops', cli: ['loop', 'show', 'build'] },
  {
    operation: 'setLoopWhenClause',
    namespace: 'loops',
    cli: ['loop', 'when', 'build', 'change_request.pipeline', 'on']
  },
  { operation: 'getLoopInputDefaults', namespace: 'loops', cli: ['loop', 'input', 'build'] },
  { operation: 'setLoopInputDefaults', namespace: 'loops', cli: ['loop', 'input', 'build', 'rounds=5'] },
  { operation: 'clearLoopInputDefaults', namespace: 'loops', cli: ['loop', 'input', 'build', '--clear'] },
  { operation: 'listProgramAgents', namespace: 'agents', cli: ['agent', 'list'] },
  {
    operation: 'reportAgents',
    namespace: 'agents',
    cli: ['agent', 'report', 'reviewer', '--since', '2026-12-01']
  }
] as const

const apiUrl = 'https://api.kitman.test'

/** The SDK operation a CLI command called first: the fake API refuses everything, and the error names it. */
const operationCalledBy = (args: readonly string[]) =>
  cliTest(() =>
    Effect.gen(function* () {
      yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
      yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1', activeTeamId: 'team-1' })

      const failure = yield* Effect.flip(
        runEffect([...args, '--json', '--api-url', apiUrl]).pipe(
          withFetch(fakeFetch(() => new Response('refused', { status: 418 }))),
          Effect.provideService(Git, () => Effect.succeed(''))
        )
      )

      return failure instanceof KitmanClientError ? failure.operation : failure.message
    })
  )

describe('Run operation parity', () => {
  const operations: readonly {
    readonly operation: keyof KitmanClient
    readonly namespace: string
    readonly cli?: readonly string[]
  }[] = [...runOperations.map(entry => ({ ...entry, namespace: 'runs' })), ...catalogOperations, ...inboxOperations]

  for (const { operation, cli, namespace } of operations) {
    it.live(`${operation} (${cli?.join(' ') ?? 'SDK and MCP'}) is on the API, the SDK, MCP and the CLI`, () =>
      Effect.gen(function* () {
        const descriptor = publicOperationDescriptorByName.get(operation)

        expect(descriptor?.sdk.method, 'SDK operation').toBe(operation)
        expect(descriptor?.namespacePath[0], 'SDK namespace').toBe(namespace)
        expect(KitmanClient.prototype[operation], 'SDK client method').toBeInstanceOf(Function)
        expect(missingGeneratedContracts(), 'API route').not.toContain(operation)
        expect(
          CodeModeOperationDescriptors.some(exposed => exposed.name === operation),
          'MCP Code Mode operation'
        ).toBe(true)

        if (cli !== undefined) expect(yield* operationCalledBy(cli), `kitman ${cli.join(' ')}`).toBe(operation)
      })
    )
  }
})
