import * as RuntimeType from '@kitman/core/runtime-type'
import { webAddress } from '@kitman/core/web-address'
import type { Me } from '@kitman/core'
import { appDefaultPath } from './route-contract'

export type AuthSessionState = 'authenticated' | 'unauthenticated' | 'forbidden' | 'degraded'

export type AuthSessionSummary = {
  readonly state: AuthSessionState
  readonly label: string
  readonly detail: string
}

export type AuthSessionSetupGuidance = {
  readonly title: string
  readonly detail: string
  readonly nextAction: string
  readonly workspaceHint: string
}

export type AuthSessionSetupGuidanceInput = {
  readonly apiBaseUrl: string
  readonly workspaceSelected: boolean
  readonly sessionState: AuthSessionState
}

export type AuthSessionSummaryOptions = {
  readonly workspaceName?: string
  readonly workspaceSelected?: boolean
}

function statusOf<Value>(value: Value): number | undefined {
  if (!RuntimeType.isObject(value) || value === null) return undefined

  if ('status' in value && RuntimeType.isNumber(value.status)) return value.status

  if ('statusCode' in value && RuntimeType.isNumber(value.statusCode)) return value.statusCode

  return undefined
}

export function kitmanApiErrorStatus<ErrorType>(error: ErrorType): number | undefined {
  if (!RuntimeType.isObject(error) || error === null) return undefined

  return (
    statusOf(error) ??
    ('cause' in error ? kitmanApiErrorStatus(error.cause) : undefined) ??
    ('value' in error ? statusOf(error.value) : undefined)
  )
}

export function authSessionStateForError<ErrorType>(error: ErrorType): AuthSessionState {
  const status = kitmanApiErrorStatus(error)

  if (status === 401) return 'unauthenticated'

  if (status === 403) return 'forbidden'

  return 'degraded'
}

export function authSessionSummary<ErrorType>(
  me: Me | undefined,
  error: ErrorType,
  options: AuthSessionSummaryOptions = {}
): AuthSessionSummary {
  if (me) {
    const credential = me.credentialType.replaceAll('_', ' ')
    const hasWorkspace = Boolean(options.workspaceSelected || me.activeWorkspaceId || me.workspaceId)
    const workspace = options.workspaceName?.trim() || (hasWorkspace ? 'Workspace pending' : '')

    return {
      state: 'authenticated',
      label: me.actorType === 'human' ? (me.displayName ?? 'Signed in') : 'Agent session',
      detail: workspace ? `${credential} · ${workspace}` : credential
    }
  }

  const state = authSessionStateForError(error)

  if (state === 'unauthenticated') {
    return {
      state,
      label: 'Sign in required',
      detail: 'Your Kitman API session is missing or expired.'
    }
  }

  if (state === 'forbidden') {
    return {
      state,
      label: 'Workspace forbidden',
      detail: 'Your session cannot access the selected workspace.'
    }
  }

  return {
    state,
    label: 'API degraded',
    detail: 'Kitman API session state could not be verified.'
  }
}

export type AccountIdentity = { readonly name: string; readonly email?: string }

/** Who the account menu names: a person by name and email; other actors fall back to their session summary. */
export function accountIdentity(me: Me | undefined): AccountIdentity | undefined {
  if (me?.actorType !== 'human') return undefined

  const name = me.displayName ?? me.email ?? 'Signed in'

  return me.email === undefined ? { name } : { name, email: me.email }
}

export function authSessionSetupGuidance(input: AuthSessionSetupGuidanceInput): AuthSessionSetupGuidance | null {
  if (input.sessionState === 'authenticated') return null

  if (input.sessionState === 'unauthenticated') {
    return {
      title: 'Sign in to Kitman API',
      detail: `The web app is connected to ${input.apiBaseUrl}, but the current session is missing or expired.`,
      nextAction: 'Sign in with your Kitman API session, then choose a Workspace.',
      workspaceHint: 'The Workspace selector unlocks after sign-in.'
    }
  }

  if (input.sessionState === 'forbidden') {
    return {
      title: 'Choose an accessible Workspace',
      detail: `The web app reached ${input.apiBaseUrl}, but this session cannot access the selected workspace.`,
      nextAction: 'Switch Workspace or ask an administrator to grant access before changing work.',
      workspaceHint: 'Its Teams appear in the sidebar once you can access the Workspace.'
    }
  }

  return {
    title: 'Connect Kitman API',
    detail: `The web app is trying to reach ${input.apiBaseUrl}, but the Kitman API session could not be verified.`,
    nextAction: 'Start the Kitman API or set NUXT_PUBLIC_KITMAN_API_BASE_URL to the API origin, then refresh.',
    workspaceHint: 'The Workspace selector unlocks after the API returns accessible workspaces.'
  }
}

export type SignInProvider = 'github' | 'gitlab'

export const onboardingPath = '/onboarding'

/**
 * The body for Better Auth's social sign-in, back to `landing` in the app at `appUrl`; a signed `sig` means the CLI's
 * OAuth authorization sent the person here.
 */
export function socialSignInBody(provider: SignInProvider, search: string, appUrl: string, landing: string) {
  const query = new URLSearchParams(search)

  return query.has('sig')
    ? { provider, oauth_query: query.toString() }
    : {
        provider,
        callbackURL: webAddress(appUrl, landing),
        newUserCallbackURL: webAddress(appUrl, onboardingPath),
        errorCallbackURL: webAddress(appUrl, '/login')
      }
}

export function normalizedAuthRedirectPath<RedirectType>(redirect: RedirectType) {
  if (!RuntimeType.isString(redirect) || !redirect.startsWith('/') || redirect.startsWith('//')) return appDefaultPath

  return redirect
}
