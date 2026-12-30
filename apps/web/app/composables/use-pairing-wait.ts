import type { PairingCode, PairingStatus, Runner } from '@kitman/core'
import { computed, ref, watch, type Ref } from 'vue'
import { pairingView, type PairingProblem } from '../utils/runners'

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

  const problem = ref<PairingProblem>()

  let asked = 0

  let answered = 0

  const view = computed(() =>
    input.pairing.value === null
      ? undefined
      : pairingView({
          status: status.value,
          expiresAt: input.pairing.value.expiresAt,
          runners: input.runners(),
          me: input.me(),
          runnerId: input.runnerId?.(),
          now: input.now(),
          problem: problem.value
        })
  )

  async function refresh() {
    const pairing = input.pairing.value

    // Local expiry is not final: the machine may have redeemed just before it.
    if (pairing === null || view.value?.state === 'paired' || status.value.state === 'expired') return

    const ask = ++asked

    input.refetchRunners()

    try {
      const answer = await input.fetchStatus(pairing.id)

      if (input.pairing.value?.id !== pairing.id || ask < answered) return

      answered = ask
      status.value = answer

      if (answer.state !== 'expired')
        problem.value = answer.progress?.step === 'failed' ? answer.progress.problem : undefined
    } catch {
      // The next Runner event asks again.
    }
  }

  watch(
    () => input.pairing.value?.id,
    () => {
      status.value = { state: 'waiting' }
      problem.value = undefined
    },
    { flush: 'sync' }
  )

  // Kitman announces no redemption, so a machine that is still installing may have used the code by now.
  watch(
    () => view.value?.state,
    state => {
      if (state === 'expired') void refresh()
    }
  )

  return { status, view, refresh }
}
