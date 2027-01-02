import { describe, expect, it } from '@effect/vitest'
import { Notifications, type NotificationRequest } from '@kitman/tasks/application'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import { tellOfRefusedLogin } from './runner-people'

const runnerRow = {
  id: 'runner-codex-1',
  name: 'Personal runner',
  workspaceId: 'ws-1',
  scopeKind: 'personal',
  ownerUserId: 'user-1',
  scopeTeamId: null,
  teamAccessMode: 'all'
}

const makeFakeTx = (rows: readonly (typeof runnerRow)[]) => {
  const tx = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Effect.succeed(rows)
        })
      })
    })
  }

  // SAFETY: test double; tellOfRefusedLogin only invokes tx.select().from(runners).where(...).limit(1).
  return tx as never
}

const makeNotifications = (sent: NotificationRequest[]) =>
  Notifications.of({
    notify: request => Effect.sync(() => void sent.push(request)),
    resolve: () => Effect.die('unexpected resolve'),
    taskEvents: () => Effect.die('unexpected taskEvents'),
    aboutTask: () => Effect.die('unexpected aboutTask'),
    commented: () => Effect.die('unexpected commented')
  })

const refusedAt = DateTime.toDate(DateTime.makeUnsafe('2026-12-31T12:00:00.000Z'))

describe('tellOfRefusedLogin', () => {
  it.effect('names the codex login add and remove commands when a Codex subscription login is refused', () =>
    Effect.gen(function* () {
      const sent: NotificationRequest[] = []

      yield* tellOfRefusedLogin(makeFakeTx([runnerRow]), {
        runnerId: runnerRow.id,
        harness: 'codex',
        wayIn: 'subscription',
        createdAt: refusedAt,
        summary: 'Your access token could not be refreshed because your refresh token was already used.'
      }).pipe(Effect.provideService(Notifications, makeNotifications(sent)))

      expect(sent).toEqual([
        {
          kind: 'runner_problem',
          recipients: ['user-1'],
          workspaceId: 'ws-1',
          subject: { kind: 'runner', id: 'runner-codex-1' },
          cause: 'login_refused:codex:2026-12-31T12:00:00.000Z',
          payload: {
            runnerName: 'Personal runner',
            problem:
              "codex's login was refused: Your access token could not be refreshed because your refresh token was already used.",
            fix: 'Check or replace the login with `kitman runner login add codex runner-codex-1` on its machine, or remove it with `kitman runner login remove codex runner-codex-1`.'
          }
        }
      ])
    })
  )

  it.effect('uses the generic sign-in or API key fix for non-subscription Codex refusals', () =>
    Effect.gen(function* () {
      const sent: NotificationRequest[] = []

      yield* tellOfRefusedLogin(makeFakeTx([runnerRow]), {
        runnerId: runnerRow.id,
        harness: 'codex',
        wayIn: 'api_key',
        createdAt: refusedAt,
        summary: '401 Unauthorized'
      }).pipe(Effect.provideService(Notifications, makeNotifications(sent)))

      expect(sent).toMatchObject([
        {
          payload: {
            fix: "Sign in to codex again on this Runner's machine, or check its API key."
          }
        }
      ])
    })
  )
})
