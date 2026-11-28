/** True at 1024px and wider, where a list opens its items in a pane beside it. */
export function useWideLayout() {
  const wide = ref(false)

  let media: MediaQueryList | undefined

  const onMedia = (event: MediaQueryListEvent) => {
    wide.value = event.matches
  }

  onMounted(() => {
    media = window.matchMedia('(min-width: 1024px)')
    wide.value = media.matches
    media.addEventListener('change', onMedia)
  })

  onBeforeUnmount(() => media?.removeEventListener('change', onMedia))

  return wide
}
