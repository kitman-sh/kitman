import { decodeJsonStringOption } from '@kitman/core/json'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  DecisionLimits,
  defaultDecisionLimits,
  AcceptableProviderId,
  DefaultReleaseChannel,
  defaultWorkspaceModelRoutingPolicy,
  ReleaseChannels,
  WorkspaceModelRoutingPolicy,
  type DecisionLimitNames,
  type ReleaseChannel,
  type WorkspaceNotificationPreferences
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'

const DefaultWorkspaceNotificationPreferences: WorkspaceNotificationPreferences = {
  decisionsRequiringAttention: true,
  workReadyForReview: true
}

const parsedMetadata = <Metadata>(metadata: Metadata) => {
  if (!RuntimeType.isString(metadata)) return metadata

  return Option.getOrUndefined(decodeJsonStringOption(metadata))
}

/** A Workspace's notification preferences from its stored metadata, as text or parsed; a group left unset is on. */
export function workspaceNotificationPreferences<Metadata>(metadata: Metadata): WorkspaceNotificationPreferences {
  const parsed = parsedMetadata(metadata)

  const value =
    RuntimeType.isObject(parsed) && parsed !== null
      ? Object.getOwnPropertyDescriptor(parsed, 'notificationPreferences')?.value
      : undefined

  if (!RuntimeType.isObject(value) || value === null || Array.isArray(value)) {
    return DefaultWorkspaceNotificationPreferences
  }

  const decisionsRequiringAttention = Object.getOwnPropertyDescriptor(value, 'decisionsRequiringAttention')?.value
  const workReadyForReview = Object.getOwnPropertyDescriptor(value, 'workReadyForReview')?.value

  return {
    decisionsRequiringAttention: RuntimeType.isBoolean(decisionsRequiringAttention)
      ? decisionsRequiringAttention
      : DefaultWorkspaceNotificationPreferences.decisionsRequiringAttention,
    workReadyForReview: RuntimeType.isBoolean(workReadyForReview)
      ? workReadyForReview
      : DefaultWorkspaceNotificationPreferences.workReadyForReview
  }
}

/** A Workspace's release channel from its stored metadata, as text or parsed; `stable` when none is stored. */
export function workspaceReleaseChannel<Metadata>(metadata: Metadata): ReleaseChannel {
  const parsed = parsedMetadata(metadata)

  const value =
    RuntimeType.isObject(parsed) && parsed !== null
      ? Object.getOwnPropertyDescriptor(parsed, 'releaseChannel')?.value
      : undefined

  return ReleaseChannels.find(channel => channel === value) ?? DefaultReleaseChannel
}

const decodeWorkspaceModelRoutingPolicy = Schema.decodeUnknownOption(WorkspaceModelRoutingPolicy)

const isAcceptableProvider = Schema.is(AcceptableProviderId)

/** A Workspace's model routing policy from its stored metadata, as text or parsed; defaults when absent or malformed. */
export function workspaceModelRouting<Metadata>(metadata: Metadata): Required<WorkspaceModelRoutingPolicy> {
  const parsed = parsedMetadata(metadata)

  const value =
    RuntimeType.isObject(parsed) && parsed !== null
      ? Object.getOwnPropertyDescriptor(parsed, 'modelRouting')?.value
      : undefined

  if (!RuntimeType.isObject(value) || value === null || Array.isArray(value)) {
    return defaultWorkspaceModelRoutingPolicy
  }

  const accepted = Object.getOwnPropertyDescriptor(value, 'acceptedProviders')?.value

  // A provider taken off the list since must not turn the rest of the stored policy into the defaults.
  const acceptedProviders = Array.isArray(accepted) ? accepted.filter(isAcceptableProvider) : []

  return Option.match(decodeWorkspaceModelRoutingPolicy({ ...value, acceptedProviders }), {
    onNone: () => defaultWorkspaceModelRoutingPolicy,
    onSome: decoded => ({
      posture: decoded.posture ?? defaultWorkspaceModelRoutingPolicy.posture,
      disabledHarnesses: decoded.disabledHarnesses ?? defaultWorkspaceModelRoutingPolicy.disabledHarnesses,
      disabledModels: decoded.disabledModels ?? defaultWorkspaceModelRoutingPolicy.disabledModels,
      customModels: decoded.customModels ?? defaultWorkspaceModelRoutingPolicy.customModels,
      overrides: decoded.overrides ?? defaultWorkspaceModelRoutingPolicy.overrides,
      crossVendorReview: decoded.crossVendorReview ?? defaultWorkspaceModelRoutingPolicy.crossVendorReview,
      acceptedProviders
    })
  })
}

/** A Workspace's decision limits from its stored metadata, as text or parsed; each limit unset or malformed is its default. */
export function workspaceDecisionLimits<Metadata>(metadata: Metadata): DecisionLimits {
  const parsed = parsedMetadata(metadata)

  const value =
    RuntimeType.isObject(parsed) && parsed !== null
      ? Object.getOwnPropertyDescriptor(parsed, 'decisionLimits')?.value
      : undefined

  const limits = RuntimeType.isObject(value) && value !== null && !Array.isArray(value) ? value : {}

  const limit = (name: (typeof DecisionLimitNames)[number]) =>
    Option.getOrElse(
      Schema.decodeUnknownOption(DecisionLimits.fields[name])(Object.getOwnPropertyDescriptor(limits, name)?.value),
      () => defaultDecisionLimits[name]
    )

  return {
    optionsPerQuestion: limit('optionsPerQuestion'),
    blocksPerBody: limit('blocksPerBody'),
    tableRows: limit('tableRows'),
    chartSeries: limit('chartSeries'),
    pointsPerSeries: limit('pointsPerSeries'),
    artifactHeight: limit('artifactHeight')
  }
}
