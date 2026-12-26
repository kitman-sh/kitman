import { describe, expect, test } from 'vitest'
import {
  accountIdentity,
  authSessionSetupGuidance,
  authSessionStateForError,
  authSessionSummary,
  kitmanApiErrorStatus,
  normalizedAuthRedirectPath,
  socialSignInBody
} from './auth-session'

describe('auth session presentation', () => {
  test('classifies direct and nested Kitman API status errors', () => {
    expect(kitmanApiErrorStatus({ status: 401 })).toBe(401)
    expect(kitmanApiErrorStatus({ value: { statusCode: 403 } })).toBe(403)
    expect(kitmanApiErrorStatus(new Error('getMe failed', { cause: { status: 401 } }))).toBe(401)
    expect(authSessionStateForError({ status: 401 })).toBe('unauthenticated')
    expect(authSessionStateForError(new Error('getMe failed', { cause: { status: 401 } }))).toBe('unauthenticated')
    expect(authSessionStateForError({ status: 403 })).toBe('forbidden')
    expect(authSessionStateForError(new Error('offline'))).toBe('degraded')
  })

  test('summarizes authenticated and failed states explicitly', () => {
    expect(
      authSessionSummary(
        {
          actorType: 'human',
          actorId: 'user-1',
          userId: 'user-1',
          displayName: 'Ada Lovelace',
          credentialType: 'human_session',
          activeWorkspaceId: 'workspace-1'
        },
        undefined,
        { workspaceName: 'Workspace One' }
      )
    ).toEqual({
      state: 'authenticated',
      label: 'Ada Lovelace',
      detail: 'human session · Workspace One'
    })

    expect(
      authSessionSummary(
        {
          actorType: 'human',
          actorId: 'user-1',
          userId: 'user-1',
          credentialType: 'human_session',
          activeWorkspaceId: 'workspace-1'
        },
        undefined
      )
    ).toEqual({
      state: 'authenticated',
      label: 'Signed in',
      detail: 'human session · Workspace pending'
    })

    expect(authSessionSummary(undefined, { status: 403 })).toMatchObject({
      state: 'forbidden',
      label: 'Workspace forbidden'
    })
  })

  test('names the signed-in person by name and email, and leaves an agent to its session summary', () => {
    const human = { actorType: 'human', actorId: 'user-1', userId: 'user-1', credentialType: 'human_session' } as const

    expect(accountIdentity({ ...human, displayName: 'Ada Lovelace', email: 'ada@example.test' })).toEqual({
      name: 'Ada Lovelace',
      email: 'ada@example.test'
    })
    expect(accountIdentity({ ...human, email: 'ada@example.test' })).toEqual({
      name: 'ada@example.test',
      email: 'ada@example.test'
    })
    expect(accountIdentity(human)).toEqual({ name: 'Signed in' })
    expect(
      accountIdentity({ actorType: 'agent', actorId: 'agent-1', agentId: 'agent-1', credentialType: 'agent_auth' })
    ).toBeUndefined()
    expect(accountIdentity(undefined)).toBeUndefined()
  })

  test('signs a person in to the web, or continues the CLI authorization that sent them here', () => {
    expect(socialSignInBody('gitlab', '?redirect=%2Finbox', 'http://localhost:3010/', '/inbox')).toEqual({
      provider: 'gitlab',
      callbackURL: 'http://localhost:3010/inbox',
      newUserCallbackURL: 'http://localhost:3010/onboarding',
      errorCallbackURL: 'http://localhost:3010/login'
    })

    expect(socialSignInBody('gitlab', '?redirect=%2Finbox', 'https://kitman.example/app/', '/inbox')).toEqual({
      provider: 'gitlab',
      callbackURL: 'https://kitman.example/app/inbox',
      newUserCallbackURL: 'https://kitman.example/app/onboarding',
      errorCallbackURL: 'https://kitman.example/app/login'
    })

    const signedQuery =
      '?client_id=kitman-cli&redirect_uri=http%3A%2F%2F127.0.0.1%3A49152%2Fauth%2Fcallback&exp=123&sig=signed'

    expect(socialSignInBody('github', signedQuery, 'http://localhost:3010/', '/inbox')).toEqual({
      provider: 'github',
      oauth_query: signedQuery.slice(1)
    })
  })

  test('normalizes auth redirects to the current web origin', () => {
    expect(normalizedAuthRedirectPath('/inbox?tab=work')).toBe('/inbox?tab=work')
    expect(normalizedAuthRedirectPath('https://example.com/callback')).toBe('/inbox')
    expect(normalizedAuthRedirectPath('//example.com/callback')).toBe('/inbox')
    expect(normalizedAuthRedirectPath(undefined)).toBe('/inbox')
  })

  test('explains first-run API setup when the Kitman API cannot be reached', () => {
    expect(
      authSessionSetupGuidance({
        apiBaseUrl: 'http://localhost:3000',
        workspaceSelected: false,
        sessionState: 'degraded'
      })
    ).toEqual({
      title: 'Connect Kitman API',
      detail: 'The web app is trying to reach http://localhost:3000, but the Kitman API session could not be verified.',
      nextAction: 'Start the Kitman API or set NUXT_PUBLIC_KITMAN_API_BASE_URL to the API origin, then refresh.',
      workspaceHint: 'The Workspace selector unlocks after the API returns accessible workspaces.'
    })
  })

  test('does not show setup guidance for authenticated selection states', () => {
    expect(
      authSessionSetupGuidance({
        apiBaseUrl: 'https://api.example.test',
        workspaceSelected: true,
        sessionState: 'authenticated'
      })
    ).toBeNull()

    expect(
      authSessionSetupGuidance({
        apiBaseUrl: 'https://api.example.test',
        workspaceSelected: true,
        sessionState: 'authenticated'
      })
    ).toBeNull()
  })
})
