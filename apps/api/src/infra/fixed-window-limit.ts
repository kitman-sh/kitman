const DefaultMaxEntries = 10_000

/** Counts requests per client in fixed windows; per API process and in memory, strictly bounded in size. */
export function fixedWindowLimit(windowMs: number, maxEntries = DefaultMaxEntries) {
  const windows = new Map<string, { count: number; resetAt: number }>()

  return (client: string, now: number, limit: number) => {
    const window = windows.get(client)

    if (window !== undefined && window.resetAt > now) {
      window.count += 1

      return window.count <= limit
    }

    if (window !== undefined) windows.delete(client)

    if (windows.size >= maxEntries) {
      for (const [key, entry] of windows) if (entry.resetAt <= now) windows.delete(key)

      for (const key of windows.keys()) {
        if (windows.size < maxEntries) break
        windows.delete(key)
      }
    }

    windows.set(client, { count: 1, resetAt: now + windowMs })

    return 1 <= limit
  }
}
