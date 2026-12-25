import { encodeJsonStringSync } from '@kitman/core/json'
import type { PairingReport } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { HttpError } from '../http-error'
import { fixedWindowLimit } from '../infra/fixed-window-limit'
import { PairingService, type PairingServiceValue } from '../services/pairing.service'
import { clientOf } from './pairing'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'https://api.kitman.test',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const signedIn = {
  handler: () => new Response('auth'),
  api: {
    getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
    getAgentSession: () => Promise.resolve(null)
  }
}

const anonymous = {
  handler: () => new Response('auth'),
  api: { getSession: () => Promise.resolve(null), getAgentSession: () => Promise.resolve(null) }
}

const credentials = {
  accessToken: 'access',
  refreshToken: 'refresh',
  expiresIn: 3600,
  workspaceId: 'ws_1',
  userId: 'u_1'
}

function pairingService(overrides: Partial<PairingServiceValue>) {
  return PairingService.of({
    mint: () => Effect.fail(new TestFailure({ message: 'not used' })),
    redeem: () => Effect.fail(new TestFailure({ message: 'not used' })),
    report: () => Effect.fail(new TestFailure({ message: 'not used' })),
    status: () => Effect.fail(new TestFailure({ message: 'not used' })),
    ...overrides
  })
}

function testApp(service: PairingServiceValue, auth: typeof signedIn | typeof anonymous = anonymous) {
  return createApp({
    context: Context.make(PairingService, service),
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: auth as never
  })
}

const redeem = (code: string, client: string) =>
  new Request('http://localhost/v1/pairing-codes/redeem', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': client },
    body: encodeJsonStringSync({ code })
  })

describe('Pairing routes', () => {
  it.effect('mints a code for the signed-in person in the Workspace', () =>
    Effect.gen(function* () {
      const minted: string[] = []

      const app = yield* testApp(
        pairingService({
          mint: (actor, workspaceId) => {
            minted.push(`${actor.actorId}:${workspaceId}`)

            return Effect.succeed({
              id: 'pairing_1',
              code: 'kp_abc',
              expiresAt: '2026-10-18T12:10:00.000Z',
              command: 'curl …'
            })
          }
        }),
        signedIn
      )

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/pairing-codes', { method: 'POST' }))
      )

      expect(response.status).toBe(200)
      expect(minted).toEqual(['user_1:ws_1'])
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({
          id: 'pairing_1',
          code: 'kp_abc',
          expiresAt: '2026-10-18T12:10:00.000Z',
          command: 'curl …'
        })
      )
    })
  )

  it.effect('mints a code for a shared Runner, returning the code and the one-line install command', () =>
    Effect.gen(function* () {
      const targets: unknown[] = []

      const app = yield* testApp(
        pairingService({
          mint: (_actor, _workspaceId, target) => {
            targets.push(target)

            return Effect.succeed({
              id: 'pairing_shared',
              code: 'kp_shared',
              expiresAt: '2026-10-18T12:10:00.000Z',
              command: 'curl -fsSL https://api.kitman.test/v1/pairing/install.sh | sh -s -- kp_shared'
            })
          }
        }),
        signedIn
      )

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/pairing-codes', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ target: { kind: 'shared', name: 'build-server', labels: ['linux'] } })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(targets).toEqual([{ kind: 'shared', name: 'build-server', labels: ['linux'] }])
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({
          id: 'pairing_shared',
          code: 'kp_shared',
          expiresAt: '2026-10-18T12:10:00.000Z',
          command: 'curl -fsSL https://api.kitman.test/v1/pairing/install.sh | sh -s -- kp_shared'
        })
      )
    })
  )

  it.effect('refuses to mint without a signed-in person', () =>
    Effect.gen(function* () {
      const app = yield* testApp(pairingService({}))

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/pairing-codes', { method: 'POST' }))
      )

      expect(response.status).toBe(401)
    })
  )

  it.effect('redeems a code without a credential, and refuses a reused, expired or unknown one by its code', () =>
    Effect.gen(function* () {
      const app = yield* testApp(
        pairingService({
          redeem: ({ code }) => {
            if (code === 'kp_good') return Effect.succeed(credentials)

            if (code === 'kp_used')
              return Effect.fail(new HttpError(410, 'pairing_code_redeemed', 'This Pairing Code was already used'))

            if (code === 'kp_old')
              return Effect.fail(new HttpError(410, 'pairing_code_expired', 'This Pairing Code has expired'))

            return Effect.fail(new HttpError(404, 'pairing_code_unknown', 'No such Pairing Code'))
          }
        })
      )

      const outcome = (code: string) =>
        Effect.promise(() =>
          app
            .handle(redeem(code, '203.0.113.1'))
            .then(response => response.json().then(body => ({ status: response.status, body })))
        )

      expect(yield* outcome('kp_good')).toEqual({ status: 200, body: credentials })
      expect((yield* outcome('kp_used')).body.error.code).toBe('pairing_code_redeemed')
      expect((yield* outcome('kp_old')).body.error.code).toBe('pairing_code_expired')
      expect(yield* outcome('kp_nope')).toMatchObject({
        status: 404,
        body: { error: { code: 'pairing_code_unknown' } }
      })
    })
  )

  it.effect('limits how often one client may try to redeem, leaving other clients alone', () =>
    Effect.gen(function* () {
      let attempts = 0

      const app = yield* testApp(
        pairingService({
          redeem: () => {
            attempts += 1

            return Effect.fail(new HttpError(404, 'pairing_code_unknown', 'No such Pairing Code'))
          }
        })
      )

      const status = (client: string) =>
        Effect.promise(() => app.handle(redeem('kp_guess', client)).then(response => response.status))

      const statuses: number[] = []

      for (let attempt = 0; attempt < 11; attempt += 1) statuses.push(yield* status('198.51.100.7'))

      expect(statuses.slice(0, 10)).toEqual(Array(10).fill(404))
      expect(statuses[10]).toBe(429)
      expect(attempts).toBe(10)
      expect(yield* status('198.51.100.8')).toBe(404)
    })
  )

  it.effect('takes a problem with a failed step alone, and limits reports as it does redeeming, apart from it', () =>
    Effect.gen(function* () {
      const reported: PairingReport[] = []

      const app = yield* testApp(
        pairingService({
          redeem: () => Effect.succeed(credentials),
          report: input => {
            reported.push(input)

            return Effect.succeed({ step: 'ready', at: '2026-10-18T12:00:00.000Z' })
          }
        })
      )

      const problem = { code: 'first_check_failed', message: 'The first check failed', fix: 'Run kitman runner doctor' }

      const status = (body: { readonly code: string; readonly step: string; readonly problem?: typeof problem }) =>
        Effect.promise(() =>
          app
            .handle(
              new Request('http://localhost/v1/pairing-codes/report', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.20' },
                body: encodeJsonStringSync(body)
              })
            )
            .then(response => response.status)
        )

      expect(yield* status({ code: 'kp_1', step: 'failed', problem })).toBe(200)
      expect(yield* status({ code: 'kp_1', step: 'failed' })).toBe(400)
      expect(yield* status({ code: 'kp_1', step: 'failed', problem: { ...problem, code: 'unheard_of' } })).toBe(400)
      expect(yield* status({ code: 'kp_1', step: 'rebooting' })).toBe(400)
      expect(reported).toEqual([{ code: 'kp_1', step: 'failed', problem }])

      const statuses: number[] = []

      while (!statuses.includes(429) && statuses.length < 20)
        statuses.push(yield* status({ code: 'kp_1', step: 'ready' }))

      expect(reported).toHaveLength(10)
      expect(statuses.at(-1)).toBe(429)

      const redeemed = yield* Effect.promise(() => app.handle(redeem('kp_1', '198.51.100.20')))

      expect(redeemed.status).toBe(200)
    })
  )

  it.effect('serves the install script for this deployment', () =>
    Effect.gen(function* () {
      const app = yield* testApp(pairingService({}))
      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/pairing/install.sh')))
      const script = yield* Effect.promise(() => response.text())

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/x-shellscript')
      expect(script.startsWith('#!/bin/sh')).toBe(true)
      expect(script).toContain("KITMAN_API_URL='https://api.kitman.test'")
    })
  )

  it.effect('prefers CF-Connecting-IP in clientOf and strictly bounds fixedWindowLimit entries', () =>
    Effect.sync(() => {
      const cfRequest = new Request('http://localhost/v1/pairing-codes/redeem', {
        headers: { 'cf-connecting-ip': '198.51.100.42', 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }
      })

      expect(clientOf(cfRequest, null)).toBe('198.51.100.42')

      const xffRequest = new Request('http://localhost/v1/pairing-codes/redeem', {
        headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }
      })

      expect(clientOf(xffRequest, null)).toBe('10.0.0.1')

      // Bounded cap evicts oldest clients under spoofed IP floods instead of growing unboundedly.
      const limit = fixedWindowLimit(60_000, 3)
      expect(limit('ip-1', 1_000, 1)).toBe(true)
      expect(limit('ip-1', 1_000, 1)).toBe(false)
      expect(limit('ip-2', 1_000, 1)).toBe(true)
      expect(limit('ip-3', 1_000, 1)).toBe(true)
      // Adding ip-4 evicts oldest (ip-1), proving the map never exceeds maxEntries=3.
      expect(limit('ip-4', 1_000, 1)).toBe(true)
      expect(limit('ip-1', 1_000, 1)).toBe(true)
    })
  )
})
