import { TranscriptStore, type TranscriptStoreValue } from '@kitman/application'
import type { AgentEvent, Run, RunTerminalOpenInput, StepAttempt } from '@kitman/core'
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

const callOpenTerminal = (body: RunTerminalOpenInput, options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const audited: unknown[] = []
    const transcripted: { stepAttemptId: string; event: AgentEvent; authorUserId?: string }[] = []

    const authorized: { runnerId: string; workspaceId: string }[] = []

    const runnerService: Partial<RunnerServiceValue> = {
      authorizeTerminal:
        options.runnerAuth ??
        ((actor, runnerId, workspaceId) => {
          authorized.push({ runnerId, workspaceId })

          return actor.actorType === 'human' && actor.userId === 'user-1'
            ? Effect.succeed({ runnerId, userId: actor.userId })
            : Effect.fail(new ForbiddenError("Only runner-1's owner may open a terminal on it."))
        })
    }

    const transcriptStore: Partial<TranscriptStoreValue> = {
      appendNext: input =>
        Effect.sync(() => {
          transcripted.push(input)

          return transcripted.length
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
        ),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(TranscriptStore, transcriptStore as TranscriptStoreValue)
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
        new Request('http://localhost/v1/runs/run-1/terminal', {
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

    return { status: response.status, payload, audited, transcripted, authorized }
  })

describe('POST /v1/runs/:runId/terminal', () => {
  it.effect('authorizes the Runner owner, records the audit event, and appends to the Transcript', () =>
    Effect.gen(function* () {
      const result = yield* callOpenTerminal({ mode: 'shell' })

      expect(result.status).toBe(200)
      expect(result.authorized).toEqual([{ runnerId: 'runner-1', workspaceId: 'workspace-1' }])
      expect(result.payload).toMatchObject({
        runId: 'run-1',
        runnerId: 'runner-1',
        stepAttemptId: 'attempt-1',
        mode: 'shell'
      })
      expect(result.audited).toEqual([
        {
          actor: { actorType: 'human', actorId: 'user-1' },
          workspaceId: 'workspace-1',
          action: 'run_terminal_opened',
          entityType: 'run',
          entityId: 'run-1',
          metadata: {
            mode: 'shell',
            runnerId: 'runner-1',
            stepAttemptId: 'attempt-1'
          }
        }
      ])
      expect(result.transcripted).toEqual([
        {
          stepAttemptId: 'attempt-1',
          event: { kind: 'terminal_opened', mode: 'shell', runnerId: 'runner-1' },
          authorUserId: 'user-1'
        }
      ])
    })
  )

  it.effect('refuses a person who does not own the Runner without auditing or appending to the Transcript', () =>
    Effect.gen(function* () {
      const result = yield* callOpenTerminal({ mode: 'shell' }, { userId: 'user-other' })

      expect(result.status).toBe(403)
      expect(result.audited).toEqual([])
      expect(result.transcripted).toEqual([])
    })
  )

  it.effect('refuses a non-human actor', () =>
    Effect.gen(function* () {
      const result = yield* callOpenTerminal({ mode: 'attach' }, { agent: true })

      expect(result.status).toBe(403)
      expect(result.audited).toEqual([])
      expect(result.transcripted).toEqual([])
    })
  )

  it.effect('refuses when the Run has no StepAttempt on a Runner', () =>
    Effect.gen(function* () {
      const result = yield* callOpenTerminal({ mode: 'shell' }, { attempts: [] })

      expect(result.status).toBe(409)
      expect(result.audited).toEqual([])
      expect(result.transcripted).toEqual([])
    })
  )

  it.effect('refuses when requested runnerId does not match the Run', () =>
    Effect.gen(function* () {
      const result = yield* callOpenTerminal({ mode: 'attach', runnerId: 'runner-other' })

      expect(result.status).toBe(409)
      expect(result.audited).toEqual([])
      expect(result.transcripted).toEqual([])
    })
  )

  it.effect('passes the Run workspaceId when authorizing a caller-supplied runnerId with no attempts yet', () =>
    Effect.gen(function* () {
      const result = yield* callOpenTerminal(
        { mode: 'shell', runnerId: 'runner-b' },
        {
          attempts: [],
          runnerAuth: (_actor, runnerId, workspaceId) =>
            workspaceId === 'workspace-1' && runnerId === 'runner-b'
              ? Effect.fail(new ForbiddenError('Runner runner-b does not serve this Workspace.'))
              : Effect.succeed({ runnerId, userId: 'user-1' })
        }
      )

      expect(result.status).toBe(403)
      expect(result.audited).toEqual([])
      expect(result.transcripted).toEqual([])
    })
  )
})
