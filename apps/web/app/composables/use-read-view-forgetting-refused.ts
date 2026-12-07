import { AsyncResult } from '@effect/atom-vue'
import * as Option from 'effect/Option'
import { computed, watch } from 'vue'
import { denied, readView } from '~/utils/kitman-atoms'

/** Once a read is refused or not found, nothing read before that shows again, even as stale after a later failure. */
export function useReadViewForgettingRefused<A, E>(read: () => AsyncResult.AsyncResult<A, E>) {
  const forgotten = new Set<unknown>()

  watch(
    read,
    result => {
      if (AsyncResult.isFailure(result) && denied(result.cause) && Option.isSome(result.previousSuccess))
        forgotten.add(result.previousSuccess.value.value)
    },
    { flush: 'sync', immediate: true }
  )

  return computed(() => readView(read(), { forgotten }))
}
