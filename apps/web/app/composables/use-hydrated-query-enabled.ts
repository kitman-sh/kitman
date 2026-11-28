import type { MaybeRefOrGetter } from 'vue'

export function useHydratedQueryEnabled(enabled: MaybeRefOrGetter<boolean> = true) {
  const hydrated = useState('kitman:hydrated-query-enabled', () => false)

  if (import.meta.client) {
    onMounted(() => {
      hydrated.value = true
    })
  }

  return computed(() => hydrated.value && toValue(enabled))
}
