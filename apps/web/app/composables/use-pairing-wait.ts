import type { PairingCode, PairingStatus, Runner } from '@kitman/core'
import { computed, ref, type Ref } from 'vue'
import { pairingView } from '../utils/runners'

export function usePairingWait(input: {
  readonly pairing: Ref<PairingCode | null>
  readonly runners: () => readonly Runner[]
  readonly me: () => string | undefined
  readonly runnerId?: () => string | undefined
  readonly now: () => Date
  readonly refetchRunners: () => void
  readonly fetchStatus: (pairingId: string) => Promise<PairingStatus>
}) {
  const status = ref<PairingStatus>({ state: 'waiting' })

  const view = computed(() =>
    input.pairing.value === null
      ? undefined
      : pairingView({
          status: status.value,
          expiresAt: input.pairing.value.expiresAt,
          runners: input.runners(),
          me: input.me(),
          runnerId: input.runnerId?.(),
          now: input.now()
        })
  )

  async function refresh() {
    const pairing = input.pairing.value

    // Local expiry is not final: the machine may have redeemed just before it.
    if (pairing === null || view.value?.state === 'paired' || status.value.state === 'expired') return

    input.refetchRunners()

    try {
      const answer = await input.fetchStatus(pairing.id)

      if (input.pairing.value?.id === pairing.id) status.value = answer
    } catch {
      // The next Runner event asks again.
    }
  }

  return { status, view, refresh }
}
