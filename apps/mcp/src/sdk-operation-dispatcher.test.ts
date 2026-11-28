import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { KitmanClient } from '@kitman-sh/sdk'
import { dispatchSdkOperation } from './sdk-operation-dispatcher'

describe('SDK operation dispatcher', () => {
  it.effect('maps operation object fields to KitmanClient method parameters', () =>
    Effect.gen(function* () {
      const calls: unknown[][] = []

      const client = {
        createTaskLink: (...args: unknown[]) =>
          Promise.resolve().then(() => {
            calls.push(args)

            return { id: 'link-1' }
          })
      }

      expect(
        yield* dispatchSdkOperation(asKitmanClient(client), 'createTaskLink', {
          taskId: 'task-1',
          input: { kind: 'merge_request', url: 'https://gitlab.example/mr/1' }
        })
      ).toEqual({ id: 'link-1' })
      expect(calls).toEqual([['task-1', { kind: 'merge_request', url: 'https://gitlab.example/mr/1' }]])
    })
  )

  it.effect('maps runner WorkUnit lifecycle operation fields to public SDK parameters', () =>
    Effect.gen(function* () {
      const calls: unknown[][] = []

      const client = {
        claimRunnerWorkUnit: (...args: unknown[]) =>
          Promise.resolve().then(() => {
            calls.push(args)

            return { attempt: { id: 'step-attempt-1' } }
          })
      }

      const input = { teamId: 'team-1', leaseDurationSeconds: 30 }

      expect(
        yield* dispatchSdkOperation(asKitmanClient(client), 'claimRunnerWorkUnit', { runnerId: 'runner-1', input })
      ).toEqual({
        attempt: { id: 'step-attempt-1' }
      })
      expect(calls).toEqual([['runner-1', input]])
    })
  )

  it.effect('passes the stopRun idempotency key to the SDK as a string', () =>
    Effect.gen(function* () {
      const calls: unknown[][] = []

      const client = {
        stopRun: (...args: unknown[]) =>
          Promise.resolve().then(() => {
            calls.push(args)

            return { status: 'accepted' }
          })
      }

      expect(
        yield* dispatchSdkOperation(asKitmanClient(client), 'stopRun', {
          runId: 'run-1',
          idempotencyKey: 'stop-1'
        })
      ).toEqual({ status: 'accepted' })
      expect(calls).toEqual([['run-1', 'stop-1']])
    })
  )

  describe("sends a parameter that is its route's only field", () => {
    const team = { workspaceId: 'w', teamId: 't' }
    const teamPath = '/v1/workspaces/w/teams/t'

    it.effect.each([
      ['setDefaultWorkflowState', { ...team, stateId: 's' }, 'PUT', `${teamPath}/default-state`, { stateId: 's' }],
      ['setTeamTriage', { ...team, enabled: true }, 'PUT', `${teamPath}/triage`, { enabled: true }],
      [
        'setTeamTriageRotation',
        { ...team, memberIds: ['m'] },
        'PUT',
        `${teamPath}/triage/rotation`,
        { memberIds: ['m'] }
      ],
      [
        'setTriageRuleEnabled',
        { ...team, ruleId: 'r', enabled: false },
        'PUT',
        `${teamPath}/triage/rules/r/enabled`,
        { enabled: false }
      ],
      ['reorderTriageRules', { ...team, ruleIds: ['r'] }, 'PUT', `${teamPath}/triage/rules/order`, { ruleIds: ['r'] }],
      [
        'starSavedView',
        { workspaceId: 'w', viewId: 'v', starred: true },
        'PUT',
        '/v1/workspaces/w/saved-views/v/star',
        { starred: true }
      ],
      [
        'addStandingConstraint',
        { workspaceId: 'w', repoBindingId: 'b', text: 'Keep it short' },
        'POST',
        '/v1/workspaces/w/repo-bindings/b/constraints',
        { text: 'Keep it short' }
      ],
      ['stopRun', { runId: 'r', idempotencyKey: 'k' }, 'POST', '/v1/runs/r/stop', { idempotencyKey: 'k' }],
      [
        'listForgeRepositories',
        { workspaceId: 'w', connectionId: 'c', page: 2 },
        'GET',
        '/v1/workspaces/w/forge-connections/c/repositories?page=2',
        undefined
      ],
      [
        'listForgeRepositories',
        { workspaceId: 'w', connectionId: 'c' },
        'GET',
        '/v1/workspaces/w/forge-connections/c/repositories',
        undefined
      ],
      ['searchTeamTasks', { workspaceId: 'w', query: 'login' }, 'GET', '/v1/workspaces/w/tasks?query=login', undefined],
      [
        'listLatestTaskRuns',
        { workspaceId: 'w', taskIds: ['a', 'b'] },
        'GET',
        '/v1/workspaces/w/task-runs?taskIds=a%2Cb',
        undefined
      ]
    ] as const)('%s', ([operation, args, method, path, body]) =>
      Effect.gen(function* () {
        const requests: { method: string; path: string; body: unknown }[] = []

        const client = new KitmanClient({
          baseUrl: 'https://kitman.test',
          fetch: (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input)
            requests.push({
              method: init?.method ?? 'GET',
              path: `${url.pathname}${url.search}`,
              body: RuntimeType.isString(init?.body) ? JSON.parse(init.body) : undefined
            })

            return Promise.resolve(Response.json({}))
          }
        })

        yield* dispatchSdkOperation(client, operation, args)

        expect(requests).toEqual([{ method, path, body }])
      })
    )
  })

  it.effect('rejects missing required operation parameters before SDK call', () =>
    Effect.gen(function* () {
      expect(
        (yield* Effect.flip(dispatchSdkOperation(asKitmanClient({}), 'createTaskLink', { taskId: 'task-1' }))).message
      ).toContain('createTaskLink input is missing required field input')
    })
  )
})

/** The dispatcher only calls the operation methods each test double defines. */
function asKitmanClient<Client extends object>(client: Client) {
  // SAFETY: dispatchSdkOperation looks methods up by name and calls only the ones these doubles implement.
  return client as Client & KitmanClient
}
