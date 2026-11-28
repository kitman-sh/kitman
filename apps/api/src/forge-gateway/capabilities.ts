import type { ForgeCapability, ForgeConnection } from '@kitman/core'
import type { ForgeProvider, ForgeVerb } from 'forges'
import { fullySupported } from './errors'
import { isRawOperation, rawSupported, type RawOperation } from './raw'

const capabilityNeeds: readonly (readonly [ForgeCapability, readonly (ForgeVerb | RawOperation)[]])[] = [
  ['repository_read', ['repos.get', 'contents.getFile']],
  ['repository_write', ['contents.commitFiles', 'createBranch', 'branchHead']],
  ['change_request_read', ['threads.get', 'threads.list']],
  ['change_request_write', ['threads.create', 'threads.update', 'changeRequestsFrom']],
  ['check_write', ['checks.report']],
  ['webhook_manage', ['webhooks.create', 'webhooks.delete']]
]

/** The capabilities the provider supports, natively or through Kitman's raw calls. */
export function reportedCapabilities(provider: ForgeProvider): ForgeCapability[] {
  return capabilityNeeds.flatMap(([capability, needs]) =>
    needs.every(need => (isRawOperation(need) ? rawSupported(provider, need) : fullySupported(provider, need)))
      ? [capability]
      : []
  )
}

/** Events reach Kitman only from a forge it can both make webhooks on and read their deliveries from. */
export function eventIngress(provider: ForgeProvider): ForgeConnection['eventIngress'] {
  return fullySupported(provider, 'webhooks.create') && fullySupported(provider, 'webhooks.ingest') ? 'webhooks' : 'off'
}
