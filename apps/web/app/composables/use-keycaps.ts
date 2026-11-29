import type { MaybeRefOrGetter } from 'vue'
import { kbdValue } from '~/utils/keycaps'

/** `keys` as one line of text, for a title or a sentence. */
export function useKeycapText(keys: MaybeRefOrGetter<readonly string[]>) {
  const { getKbdKey } = useKbd()

  return computed(() =>
    toValue(keys)
      .map(key => getKbdKey(kbdValue(key)))
      .join(' ')
  )
}
