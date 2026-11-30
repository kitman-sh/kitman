/** Which control of a form sent its pending request, so only that control shows a spinner. */
export const useSender = () => {
  const sender = ref<string>()

  const send = async <A>(name: string, write: () => Promise<A>): Promise<A> => {
    sender.value = name

    try {
      return await write()
    } finally {
      if (sender.value === name) sender.value = undefined
    }
  }

  return {
    busy: computed(() => sender.value !== undefined),
    send,
    sending: (name: string) => sender.value === name,
    waitReason: (name: string, reason = 'Wait for the other change to finish') =>
      sender.value !== undefined && sender.value !== name ? reason : undefined
  }
}
