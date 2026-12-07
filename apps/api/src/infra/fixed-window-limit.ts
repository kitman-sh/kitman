/** Counts requests per client in fixed windows; per API process and in memory. */
export function fixedWindowLimit(windowMs: number) {
  const windows = new Map<string, { count: number; resetAt: number }>()

  return (client: string, now: number, limit: number) => {
    if (windows.size > 10_000) for (const [key, window] of windows) if (window.resetAt <= now) windows.delete(key)

    const window = windows.get(client)

    if (window === undefined || window.resetAt <= now) {
      windows.set(client, { count: 1, resetAt: now + windowMs })

      return true
    }

    window.count += 1

    return window.count <= limit
  }
}
