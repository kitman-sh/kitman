import type { ForgeCapability, ForgeConnection, ForgeKind } from '@kitman/core'
import { ForgeLabels, githubTokenPageUrl, gitlabTokenPageUrl } from '@kitman/core/browser'

export interface ForgeSettingsRow {
  readonly id: string
  readonly title: string
  readonly detail: string
  readonly status?: { readonly label: string; readonly color: 'success' | 'warning' | 'neutral' }
  readonly capabilities?: { readonly available: string; readonly unavailable: string }
  readonly note?: string
  readonly webhookWarning?: { readonly message: string; readonly fix: 'choose-repositories' | 'see-repositories' }
  /** How an admin connects the forge this row offers. */
  readonly action?: 'github' | 'gitlab' | 'token'
  readonly connection?: ForgeConnection
}

/** The forges the access-token form offers, as people know them, with an address to show as an example. */
export const forgeTokenChoices: readonly {
  readonly value: ForgeKind
  readonly label: string
  readonly example: string
}[] = [
  { value: 'github', label: 'GitHub', example: 'https://github.com' },
  { value: 'gitlab', label: 'GitLab', example: 'https://gitlab.com' },
  { value: 'forgejo', label: 'Forgejo', example: 'https://codeberg.org' },
  { value: 'gitea', label: 'Gitea', example: 'https://gitea.com' },
  { value: 'bitbucket', label: 'Bitbucket', example: 'https://bitbucket.org' },
  { value: 'azure-devops', label: 'Azure DevOps', example: 'https://dev.azure.com/your-organization' },
  { value: 'gitee', label: 'Gitee', example: 'https://gitee.com' }
]

/** Where a person makes the token for the forge at `address`, for the forges whose page takes its name and scopes. */
export function forgeTokenPage(provider: ForgeKind | undefined, address: string) {
  const host = URL.parse(address.trim())?.hostname

  if (!host || (provider !== 'github' && provider !== 'gitlab')) return undefined

  try {
    return {
      label: `Create the token on ${ForgeLabels[provider]}`,
      url: provider === 'github' ? githubTokenPageUrl(host) : gitlabTokenPageUrl(host)
    }
  } catch {
    return undefined
  }
}

/** The address to show once `provider` is chosen: GitHub's or GitLab's own until the person has typed another. */
export function forgeAddressFor(provider: ForgeKind | undefined, address: string) {
  const own = (['github', 'gitlab'] as const).map(forge => `https://${oneClickHosts[forge]}`)

  if (address.trim() !== '' && !own.includes(address)) return address

  return provider === 'github' || provider === 'gitlab' ? `https://${oneClickHosts[provider]}` : ''
}

const capabilityLabels: Readonly<Record<ForgeCapability, string>> = {
  repository_read: 'read repositories',
  repository_write: 'create branches and commits',
  change_request_read: 'read ChangeRequests',
  change_request_write: 'open and update ChangeRequests',
  check_write: 'publish checks',
  webhook_manage: 'make webhooks'
}

const oneClickHosts: Readonly<Record<'github' | 'gitlab', string>> = { github: 'github.com', gitlab: 'gitlab.com' }

function sentence(parts: readonly string[]) {
  const text = parts.join(', ')

  return text.charAt(0).toUpperCase() + text.slice(1)
}

function isOneClick(connection: ForgeConnection) {
  return (
    (connection.provider === 'github' || connection.provider === 'gitlab') &&
    connection.host === oneClickHosts[connection.provider]
  )
}

/** Why no webhook reaches Kitman from this connection; undefined when one does or the listing did not say. */
function webhookWarning(connection: ForgeConnection): ForgeSettingsRow['webhookWarning'] {
  if (
    connection.status === 'disconnected' ||
    connection.eventIngress === 'off' ||
    connection.webhookActive ||
    connection.provider === 'github' ||
    connection.bindingWebhooks === undefined ||
    connection.bindingWebhooks === 'active'
  )
    return undefined

  return connection.bindingWebhooks === 'missing'
    ? {
        message: `Webhooks not verified. Kitman could not make a webhook on the repositories bound from this forge, so ${
          connection.provider === 'gitlab'
            ? 'it looks at their open ChangeRequests every 15 minutes instead, and no Loop starts on an event from there'
            : 'Tasks will not move on its events'
        }. Each repository you can see in the list below says why.`,
        fix: 'see-repositories'
      }
    : {
        message:
          'Webhooks not verified. No repository is bound from this forge yet, so Tasks will not move on its events. Choose repositories and Kitman makes a webhook on each.',
        fix: 'choose-repositories'
      }
}

function connectionRow(connection: ForgeConnection): ForgeSettingsRow {
  const label = ForgeLabels[connection.provider]
  const oneClick = isOneClick(connection)

  const title = oneClick
    ? connection.provider === 'gitlab'
      ? 'GitLab.com'
      : 'GitHub'
    : `${label} · ${connection.host}`

  const warning = webhookWarning(connection)

  const webhooksHealthy = connection.webhookActive || connection.bindingWebhooks === 'active'

  const events =
    connection.eventIngress === 'off' ? 'reading and delivery only' : webhooksHealthy ? 'webhooks healthy' : undefined

  const status =
    connection.status === 'connected'
      ? { label: 'Connected', color: 'success' as const }
      : connection.status === 'degraded'
        ? { label: 'Needs attention', color: 'warning' as const }
        : { label: 'Disconnected', color: 'neutral' as const }

  // SAFETY: capabilityLabels is keyed by every ForgeCapability and nothing else.
  const kinds = Object.keys(capabilityLabels) as ForgeCapability[]
  const has = new Set(connection.capabilities)
  const available = kinds.filter(kind => has.has(kind)).map(kind => capabilityLabels[kind])
  const unavailable = kinds.filter(kind => !has.has(kind)).map(kind => capabilityLabels[kind])

  const note =
    connection.eventIngress === 'off'
      ? `${label} makes no webhooks Kitman can use, so it is connected for reading and delivery only. Task automation from its events is unavailable.`
      : connection.provider === 'github' && !connection.webhookActive
        ? 'Kitman makes webhooks only through a GitHub App. Here it looks at open ChangeRequests every 15 minutes, so their Tasks move a little later, and no Loop starts on an event from GitHub.'
        : connection.provider === 'github' || connection.provider === 'gitlab'
          ? undefined
          : `Tasks move when a ChangeRequest opens, updates, merges or closes. Automation from CI state, review state and labels is unavailable on ${label}.`

  return {
    id: connection.id,
    title,
    detail: [connection.externalAccountLogin, events].filter(Boolean).join(' · '),
    status,
    ...(connection.authKind === 'access_token'
      ? { capabilities: { available: sentence(available), unavailable: sentence(unavailable) } }
      : undefined),
    ...(note === undefined ? undefined : { note }),
    ...(warning === undefined ? undefined : { webhookWarning: warning }),
    connection
  }
}

/** The connected forges, then the forges an admin can still connect. */
export function forgeSettingsRows(
  connections: readonly ForgeConnection[],
  oneClick: { readonly github: boolean; readonly gitlab: boolean }
): ForgeSettingsRow[] {
  const offered = (['github', 'gitlab'] as const).filter(
    forge => oneClick[forge] && !connections.some(connection => connection.provider === forge && isOneClick(connection))
  )

  return [
    ...connections.map(connectionRow),
    ...offered.map(forge => ({
      id: `connect-${forge}`,
      title: forge === 'github' ? 'GitHub' : 'GitLab.com',
      detail: forge === 'github' ? "One click with Kitman's GitHub App" : 'One click with your GitLab.com account',
      action: forge
    })),
    {
      id: 'connect-token',
      title: 'With an access token',
      detail: 'GitHub, GitLab, Forgejo, Gitea, Bitbucket, Azure DevOps or Gitee, on their own site or your server.',
      action: 'token'
    }
  ]
}

export interface ForgeTokenDraft {
  readonly provider: ForgeKind | undefined
  readonly baseUrl: string
  readonly accessToken: string
}

export type ForgeTokenErrors = Partial<Record<keyof ForgeTokenDraft, string>>

function addressError(provider: ForgeTokenDraft['provider'], address: string) {
  if (!address) return "Enter the forge's address."
  const url = URL.parse(address)

  if (url === null || url.protocol !== 'https:') return 'The address must start with https://.'

  if (url.username || url.password || url.search || url.hash)
    return 'Leave sign-in details, queries and fragments out of the address; the token goes below.'

  if (provider === 'azure-devops' && url.pathname.replace(/\/+$/u, '') === '')
    return 'Include the organization, such as https://dev.azure.com/your-organization.'

  return undefined
}

/** What is wrong with each field of the access-token form; nothing when it can be sent. */
export function forgeTokenErrors(draft: ForgeTokenDraft): ForgeTokenErrors {
  const address = addressError(draft.provider, draft.baseUrl.trim())

  return {
    ...(draft.provider === undefined ? { provider: 'Choose which forge this is.' } : undefined),
    ...(address === undefined ? undefined : { baseUrl: address }),
    ...(draft.accessToken.trim() === '' ? { accessToken: 'Paste an access token.' } : undefined)
  }
}
