import type {
  LivePresenceEntry,
  LivePresencePublishInput,
  LiveScope,
  LivePresenceState,
  LivePresenceSubscribeInput
} from '@kitman/core'
import type { ManagedPresenceSubscription } from '@kitman/live'
import { computed, onScopeDispose, readonly, ref } from 'vue'

export type PresencePublishOptions = Omit<LivePresencePublishInput, 'state'>

export function usePresence(input?: LivePresenceSubscribeInput) {
  const live = useKitmanLive()
  const entries = ref<LivePresenceEntry[]>([])
  const errorMessage = ref('')
  const subscription = ref<ManagedPresenceSubscription>()
  let generation = 0
  let renewalTimer: ReturnType<typeof setTimeout> | undefined
  let published: LivePresencePublishInput | undefined
  let inFlightPublish: Promise<LivePresenceEntry> | undefined

  async function subscribe(nextInput: LivePresenceSubscribeInput | undefined = input) {
    if (nextInput === undefined) throw new Error('Presence subscription input is required')
    await closeSubscription()
    const expectedGeneration = generation
    errorMessage.value = ''

    try {
      const next = await live.subscribePresence(nextInput, {
        deliverPresence: async message => {
          if (expectedGeneration !== generation || !presenceEntryMatchesScope(message.entry, nextInput.scope)) return
          applyPresenceMessage(entries.value, message.type, message.entry)
        }
      })

      if (expectedGeneration !== generation) {
        await next.close()

        return
      }

      entries.value = next.entries.filter(entry => presenceEntryMatchesScope(entry, nextInput.scope))
      subscription.value = next
    } catch (error) {
      if (expectedGeneration === generation)
        errorMessage.value = error instanceof Error ? error.message : 'Presence is unavailable'
      throw error
    }
  }

  async function publish(state: LivePresenceState, options: PresencePublishOptions) {
    errorMessage.value = ''
    const next: LivePresencePublishInput = { ...options, state, ttlSeconds: options.ttlSeconds ?? 30 }
    published = next
    const expectedGeneration = generation

    try {
      const request = publishWithRetry(expectedGeneration, published)
      inFlightPublish = request
      const entry = await request

      if (expectedGeneration === generation) scheduleRenewal(expectedGeneration)

      return entry
    } catch (error) {
      if (expectedGeneration === generation)
        errorMessage.value = error instanceof Error ? error.message : 'Presence is unavailable'
      throw error
    } finally {
      if (expectedGeneration === generation) inFlightPublish = undefined
    }
  }

  async function publishWithRetry(expectedGeneration: number, input: LivePresencePublishInput) {
    let lastError: unknown

    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (expectedGeneration !== generation || published === undefined)
        throw new Error('Presence publication was canceled.')

      try {
        return await live.publishPresence(input)
      } catch (error) {
        lastError = error

        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt))
      }
    }

    throw lastError
  }

  async function close() {
    generation += 1

    if (renewalTimer !== undefined) clearTimeout(renewalTimer)
    renewalTimer = undefined
    const hadPublishedPresence = published !== undefined
    const publishedScope = published?.scope
    published = undefined
    await closeSubscription()
    await Promise.allSettled([inFlightPublish])
    inFlightPublish = undefined

    if (hadPublishedPresence) await live.clearPresence(publishedScope)
  }

  async function closeSubscription() {
    const active = subscription.value
    subscription.value = undefined
    entries.value = []
    await active?.close()
  }

  function scheduleRenewal(expectedGeneration: number) {
    if (renewalTimer !== undefined) clearTimeout(renewalTimer)
    const current = published

    if (current === undefined || expectedGeneration !== generation) return
    renewalTimer = setTimeout(
      () => {
        renewalTimer = undefined

        if (expectedGeneration !== generation || published === undefined) return
        const request = live.publishPresence(published)
        inFlightPublish = request
        void request
          .then(
            () => scheduleRenewal(expectedGeneration),
            error => {
              if (expectedGeneration !== generation) return
              errorMessage.value = error instanceof Error ? error.message : 'Presence renewal failed'
              scheduleRenewal(expectedGeneration)
            }
          )
          .finally(() => {
            if (expectedGeneration === generation) inFlightPublish = undefined
          })
      },
      presenceRenewalDelay(current.ttlSeconds ?? 30)
    )
  }

  onScopeDispose(() => {
    void close()
  })

  return {
    entries: readonly(entries),
    activeCount: computed(() => entries.value.length),
    errorMessage: readonly(errorMessage),
    subscribe,
    publish,
    close
  }
}

export function applyPresenceMessage(
  entries: LivePresenceEntry[],
  type: 'upsert' | 'remove',
  entry: LivePresenceEntry
) {
  const index = entries.findIndex(item => item.id === entry.id)

  if (type === 'remove') {
    if (index >= 0) entries.splice(index, 1)

    return
  }

  if (index >= 0) entries.splice(index, 1, entry)
  else entries.push(entry)
}

export function presenceEntryMatchesScope(entry: LivePresenceEntry, scope: LiveScope) {
  return JSON.stringify(entry.scope) === JSON.stringify(scope)
}

export function presenceRenewalDelay(ttlSeconds: number) {
  return Math.max(1_000, Math.floor(ttlSeconds * 600))
}
