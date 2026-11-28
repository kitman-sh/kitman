import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import type { RedactionWaiver } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { RedactionService } from '../services/redaction.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

const config: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

function createTestApp(context: Context.Context<RedactionService | WorkspaceAccessService>) {
  return createApp({
    context,
    config,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user-1' }, session: { activeOrganizationId: 'ws-1' } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

const waiver: RedactionWaiver = {
  contractVersion: 'redaction-waiver.v1',
  id: 'waiver-1',
  workspaceId: 'ws-1',
  findingId: 'finding-1',
  reason: 'reviewed by security',
  authorityActorType: 'human',
  authorityActorId: 'user-1',
  authorityRole: 'admin',
  createdAt: '2026-07-12T12:00:00.000Z'
}

describe('Redaction finding routes', () => {
  it.effect('requires workspace owner or admin authority to read findings', () =>
    Effect.gen(function* () {
      const context = Context.empty().pipe(
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
          })
        ),
        Context.add(
          RedactionService,
          RedactionService.of({
            recordScan: () => Effect.fail(new TestFailure({ message: 'unused' })),
            list: () => Effect.fail(new TestFailure({ message: 'database access should not occur' })),
            waive: () => Effect.fail(new TestFailure({ message: 'unused' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws-1/redaction-findings'))
      )

      expect(response.status).toBe(403)
    })
  )

  it.effect('lists findings and records waivers through the authority-checked service', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'ADMIN' })
          })
        ),
        Context.add(
          RedactionService,
          RedactionService.of({
            recordScan: () => Effect.fail(new TestFailure({ message: 'unused' })),
            list: input => {
              calls.push(`list:${input.surfaceKind ?? 'all'}`)

              return Effect.succeed({ findings: [], waivers: [] })
            },
            waive: input => {
              calls.push(`waive:${input.findingId}`)

              return Effect.succeed(waiver)
            }
          })
        )
      )

      const app = yield* createTestApp(context)

      const listResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws-1/redaction-findings?surfaceKind=api'))
      )

      const waiverResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws-1/redaction-findings/finding-1/waivers', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ reason: 'reviewed by security' })
          })
        )
      )

      expect(listResponse.status).toBe(200)
      expect(waiverResponse.status).toBe(200)
      yield* Effect.promise(() => expect(waiverResponse.json()).resolves.toEqual(waiver))
      expect(calls).toEqual(['list:api', 'waive:finding-1'])
    })
  )
})
