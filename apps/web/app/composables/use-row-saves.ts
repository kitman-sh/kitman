/** Each row's inline saves: "Saving…" while any is in flight, then "Saved" for a few seconds once the last lands. */
export const useRowSaves = (savedFor = 3000) => {
  const inFlight = reactive(new Map<string, number>())

  const saved = reactive(new Set<string>())

  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  const track = async (rowId: string, saving: Promise<boolean>) => {
    clearTimeout(timers.get(rowId))
    saved.delete(rowId)
    inFlight.set(rowId, (inFlight.get(rowId) ?? 0) + 1)

    const succeeded = await saving

    const left = (inFlight.get(rowId) ?? 1) - 1

    if (left > 0) inFlight.set(rowId, left)
    else inFlight.delete(rowId)

    if (succeeded && left === 0) {
      saved.add(rowId)
      timers.set(
        rowId,
        setTimeout(() => saved.delete(rowId), savedFor)
      )
    }

    return succeeded
  }

  const status = (rowId: string) => (inFlight.has(rowId) ? 'Saving…' : saved.has(rowId) ? 'Saved' : '')

  onScopeDispose(() => timers.forEach(timer => clearTimeout(timer)))

  return { track, status }
}
