import type { ForgeKind } from '@kitman/core'
import {
  azureDevOps,
  bitbucket,
  forgejo,
  gitea,
  gitee,
  github,
  gitlab,
  type FetchLike,
  type ForgeProvider
} from 'forges'
import type { GitHubProvider } from 'forges/github'

export function forgeApiBase(provider: KitmanForge, host: string) {
  if (provider === 'github') return host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`

  return `https://${host}/api/v4`
}

/** The forges Kitman has raw calls and webhook routes of its own for. */
export type KitmanForge = 'github' | 'gitlab'

export interface ForgeAccess {
  readonly forge: ForgeKind
  readonly host: string
  /** A token-connected forge's root, as the person gave it; GitHub's and GitLab's API follow from `host`. */
  readonly baseUrl?: string
  readonly token: string
  /** A GitHub App installation token, whose capabilities differ from a person's token. */
  readonly installation?: boolean
}

/** Azure DevOps names the organization as the last segment of the address people use for it. */
function azureOrganization(baseUrl: string) {
  const url = new URL(baseUrl)
  const segments = url.pathname.split('/').filter(segment => segment.length > 0)
  const organization = segments.pop() ?? ''

  return { organization, baseUrl: `${url.origin}${segments.map(segment => `/${segment}`).join('')}` }
}

/** A forges provider for `access`; token-bearing calls never follow a redirect. */
export function forgeProvider(access: ForgeAccess, fetch: FetchLike): ForgeProvider {
  const auth = { type: 'token' as const, token: access.token }
  const root = access.baseUrl ?? `https://${access.host}`

  const options = {
    fetch: (url: string, init?: RequestInit) => fetch(url, { ...init, redirect: 'error' }),
    userAgent: 'kitman'
  }

  switch (access.forge) {
    case 'github':
      return github({
        ...options,
        baseUrl: forgeApiBase('github', access.host),
        auth: { ...auth, ...(access.installation ? { kind: 'installation' } : undefined) }
      })
    case 'gitlab':
      return gitlab({ ...options, baseUrl: forgeApiBase('gitlab', access.host), auth })
    case 'forgejo':
      return forgejo({ ...options, baseUrl: root, auth })
    case 'gitea':
      return gitea({ ...options, baseUrl: root, auth })
    case 'gitee':
      return gitee({ ...options, baseUrl: root, auth })
    case 'bitbucket':
      return bitbucket({ ...options, auth })
    case 'azure-devops':
      return azureDevOps({ ...options, ...azureOrganization(root), auth })
  }
}

export function isGitHubProvider(provider: ForgeProvider): provider is GitHubProvider {
  return provider.forge === 'github' && 'graphql' in provider
}
