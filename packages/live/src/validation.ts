import {
  validateLiveEvent as validateCoreLiveEvent,
  validateLiveEventPayload as validateCoreLiveEventPayload,
  validateLivePresenceMessage as validateCoreLivePresenceMessage,
  validateLivePresenceSubscribeResult as validateCoreLivePresenceSubscribeResult,
  validateLiveWebEvent as validateCoreLiveWebEvent,
  validateLiveWebFrame as validateCoreLiveWebFrame,
  type LiveEvent as LiveEventValue,
  type LiveEventPayload as LiveEventPayloadValue,
  type LivePresenceMessage as LivePresenceMessageValue,
  type LivePresenceSubscribeResult as LivePresenceSubscribeResultValue,
  type LiveWebEvent as LiveWebEventValue,
  type LiveFrame as LiveFrameValue
} from '@kitman/core/browser'

/** Maximum serialized size enforced by the shared strict core boundary. */
export { LiveMaxSerializedBytes } from '@kitman/core/browser'

export function isLiveEvent<ValueType>(value: ValueType): value is ValueType & LiveEventValue {
  return validateCoreLiveEvent(value)
}

function isLiveWebEvent<ValueType>(value: ValueType): value is ValueType & LiveWebEventValue {
  return validateCoreLiveWebEvent(value)
}

function isLiveEventPayload<ValueType>(value: ValueType): value is ValueType & LiveEventPayloadValue {
  return validateCoreLiveEventPayload(value)
}

export function isLiveFrame<ValueType>(value: ValueType): value is ValueType & LiveFrameValue {
  return validateCoreLiveWebFrame(value)
}

function isLivePresenceMessage<ValueType>(value: ValueType): value is ValueType & LivePresenceMessageValue {
  return validateCoreLivePresenceMessage(value)
}

function isLivePresenceSubscribeResult<ValueType>(
  value: ValueType
): value is ValueType & LivePresenceSubscribeResultValue {
  return validateCoreLivePresenceSubscribeResult(value)
}

/**
 * Validates the complete subscription stream without decoding opaque cursors. Frame sequence
 * numbers are bounded, orderable transport metadata; cursor values remain opaque strings.
 */
export function isValidLiveFrameOrder(frames: readonly unknown[]) {
  let replayComplete = false
  let subscriptionId: string | undefined
  let previousSequence = 0
  const seenSequences = new Set<number>()

  for (const candidate of frames) {
    if (!isLiveFrame(candidate)) return false

    if (subscriptionId === undefined) subscriptionId = candidate.subscriptionId

    if (candidate.subscriptionId !== subscriptionId) return false

    if (seenSequences.has(candidate.sequence)) return false

    if (candidate.sequence !== previousSequence + 1) return false
    seenSequences.add(candidate.sequence)
    previousSequence = candidate.sequence

    if (candidate.kind === 'replay_event') {
      if (replayComplete) return false
      continue
    }

    if (candidate.kind === 'replay_complete') {
      if (replayComplete) return false
      replayComplete = true
      continue
    }

    if (!replayComplete) return false
  }

  return replayComplete
}

export const validateLiveEvent = isLiveEvent

export const validateLiveWebEvent = isLiveWebEvent

export const validateLiveEventPayload = isLiveEventPayload

export const validateLivePresenceMessage = isLivePresenceMessage

export const validateLivePresenceSubscribeResult = isLivePresenceSubscribeResult

function compareLiveEvents(left: LiveEventValue, right: LiveEventValue) {
  const timeDifference = new Date(left.time).getTime() - new Date(right.time).getTime()

  if (timeDifference !== 0) return timeDifference

  return left.id.localeCompare(right.id)
}

/** Compatibility ordering for the pre-cursor non-web reducer. Framed consumers must not use it. */
export function orderedLiveEvents(events: readonly LiveEventValue[]) {
  return [...events].sort(compareLiveEvents)
}
