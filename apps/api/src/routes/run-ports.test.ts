import type { Run, RunPortsInput, StepAttempt } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import { AuditService } from '../services/audit.service'
import { RunService } from '../services/run.service'
import { RunnerService, type RunnerServiceValue } from '../services/runner.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

const run: Run = {
  id: 'run-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  loopId: 'build',
  resourceVersion: 1,
  status: 'running',
  trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: '2026-12-31T00:00:00.000Z', metadata: {} },
  state: { stepStates: [], resultMetadata: {} },
  createdAt: '2026-12-31T00:00:00.000Z',
  updatedAt: '2026-12-31T00:00:00.000Z'
}

const attempt = (runnerId: string, id = 'attempt-1'): StepAttempt => ({
  id,
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'build',
  sequence: 1,
  required: true,
  attempt: 1,
  status: 'running',
  inputManifest: { manifestVersion: 1, assembledAt: '2026-12-31T00:00:00.000Z', entries: [] },
  execution: {
    runner: { id: runnerId },
    metadata: {}
  },
  reviewEvidence: [],
  createdAt: '2026-12-31T00:00:00.000Z',
  updatedAt: '2026-12-31T00:00:00.000Z'
})

const delegatedAgentSession = {
  user: { id: 'user-1' },
  agent: {
    id: 'agent-1',
    name: 'OpenCode',
    mode: 'delegated',
    capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
  }
}

type HarnessOptions = {
  readonly userId?: string
  readonly agent?: boolean
  readonly attempts?: readonly StepAttempt[]
  readonly runnerAuth?: (
    actor: ActorContext,
    runnerId: string,
    workspaceId: string
  ) => Effect.Effect<{ runnerId: string; userId: string }, Error>
}

const callRunPorts = (body: RunPortsInput, options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const audited: unknown[] = []
    const authorized: { runnerId: string; workspaceId: string }[] = []

    const runnerService: Partial<RunnerServiceValue> = {
      authorizePorts:
        options.runnerAuth ??
        ((actor, runnerId, workspaceId) => {
          authorized.push({ runnerId, workspaceId })

          return actor.actorType === 'human' && actor.userId === 'user-1'
            ? Effect.succeed({ runnerId, userId: actor.userId })
            : Effect.fail(new ForbiddenError("Only runner-1's owner may access ports on it."))
        })
    }

    const app = yield* createApp({
      context: Context.empty().pipe(
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
          })
        ),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(
          RunService,
          RunService.of({
            get: () => Effect.succeed(run),
            listStepAttempts: () => Effect.succeed(options.attempts ?? [attempt('runner-1')])
          } as never)
        ),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(RunnerService, runnerService as RunnerServiceValue),
        Context.add(
          AuditService,
          AuditService.of({
            record: input => Effect.sync(() => void audited.push(input)),
            recordMany: () => Effect.void,
            list: () => Effect.succeed({ items: [] })
          })
        )
      ),
      config: {
        // SAFETY: test double; only the members this test exercises are provided.
        postgresUrl: '<redacted>' as never,
        // SAFETY: test double; only the members this test exercises are provided.
        betterAuthSecret: '<redacted>' as never,
        betterAuthUrl: 'http://localhost:3000',
        cliOauthClientId: 'kitman-cli',
        corsOrigins: [],
        port: 3000
      },
      // SAFETY: test double; only the members this test exercises are provided.
      auth: {
        handler: () => new Response('auth'),
        api: {
          getSession: () =>
            Promise.resolve(
              options.agent === true
                ? null
                : {
                    user: { id: options.userId ?? 'user-1' },
                    session: { activeOrganizationId: 'workspace-1' }
                  }
            ),
          getAgentSession: () => Promise.resolve(options.agent === true ? delegatedAgentSession : null)
        }
      } as never
    })

    const response = yield* Effect.promise(() =>
      app.handle(
        new Request('http://localhost/v1/runs/run-1/ports', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(options.agent === true ? { authorization: 'Bearer agent-token' } : undefined)
          },
          body: encodeJsonStringSync(body)
        })
      )
    )

    const payload = yield* Effect.promise(() => response.json())

    return { status: response.status, payload, audited, authorized }
  })

describe('POST /v1/runs/:runId/ports', () => {
  it.effect('authorizes the Runner owner and audits list, open, and close actions', () =>
    Effect.gen(function* () {
      const listed = yield* callRunPorts({ action: 'list' })
      expect(listed.status).toBe(200)
      expect(listed.authorized).toEqual([{ runnerId: 'runner-1', workspaceId: 'workspace-1' }])
      expect(listed.audited).toEqual([
        {
          actor: { actorType: 'human', actorId: 'user-1' },
          workspaceId: 'workspace-1',
          action: 'run_ports_listed',
          entityType: 'run',
          entityId: 'run-1',
          metadata: { runnerId: 'runner-1', stepAttemptId: 'attempt-1' }
        }
      ])

      const opened = yield* callRunPorts({ action: 'open', port: 3000 })
      expect(opened.status).toBe(200)
      expect(opened.payload).toMatchObject({
        runId: 'run-1',
        runnerId: 'runner-1',
        stepAttemptId: 'attempt-1',
        action: 'open',
        port: 3000
      })
      expect(opened.audited).toEqual([
        {
          actor: { actorType: 'human', actorId: 'user-1' },
          workspaceId: 'workspace-1',
          action: 'run_port_opened',
          entityType: 'run',
          entityId: 'run-1',
          metadata: { runnerId: 'runner-1', stepAttemptId: 'attempt-1', port: 3000 }
        }
      ])

      const closed = yield* callRunPorts({ action: 'close', port: 3000 })
      expect(closed.status).toBe(200)
      expect(closed.audited).toEqual([
        {
          actor: { actorType: 'human', actorId: 'user-1' },
          workspaceId: 'workspace-1',
          action: 'run_port_closed',
          entityType: 'run',
          entityId: 'run-1',
          metadata: { runnerId: 'runner-1', stepAttemptId: 'attempt-1', port: 3000 }
        }
      ])
    })
  )

  it.effect('refuses a person who does not own the Runner without auditing', () =>
    Effect.gen(function* () {
      const result = yield* callRunPorts({ action: 'open', port: 3000 }, { userId: 'user-other' })

      expect(result.status).toBe(403)
      expect(result.audited).toEqual([])
    })
  )

  it.effect('refuses a non-human actor without auditing', () =>
    Effect.gen(function* () {
      const result = yield* callRunPorts({ action: 'list' }, { agent: true })

      expect(result.status).toBe(403)
      expect(result.audited).toEqual([])
    })
  )

  it.effect('rejects open and close without a port', () =>
    Effect.gen(function* () {
      const opened = yield* callRunPorts({ action: 'open' })
      expect(opened.status).toBe(400)
      expect(opened.audited).toEqual([])

      const closed = yield* callRunPorts({ action: 'close' })
      expect(closed.status).toBe(400)
      expect(closed.audited).toEqual([])
    })
  )

  it.effect('refuses when the Run has no StepAttempt on a Runner or runnerId mismatches', () =>
    Effect.gen(function* () {
      const noAttempts = yield* callRunPorts({ action: 'list' }, { attempts: [] })
      expect(noAttempts.status).toBe(409)
      expect(noAttempts.audited).toEqual([])

      const mismatch = yield* callRunPorts({ action: 'list', runnerId: 'runner-other' })
      expect(mismatch.status).toBe(409)
      expect(mismatch.audited).toEqual([])
    })
  )
})
